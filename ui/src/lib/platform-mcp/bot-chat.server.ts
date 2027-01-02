import { NextRequest } from "next/server";

import { verifyWebexAssistantContext } from "@/lib/agentic-apps/assistant-clients";
import { ApiError, getAuthFromBearerOrSession } from "@/lib/api-middleware";
import { opaqueSecretDigest, randomOpaqueSecret } from "@/lib/auth/opaque-secret";
import type { AuthResult } from "@/lib/da-proxy";
import { readDynamicAgentConfig } from "@/lib/dynamic-agent-config.server";
import { getCollection } from "@/lib/mongodb";
import { requireAgentPermission, type ResourceAuthzSession } from "@/lib/rbac/resource-authz";
import { getAgentId } from "@/types/a2a";
import type { Conversation } from "@/types/mongodb";

export const PLATFORM_BOT_CHAT_HEADER = "x-caipe-platform-bot-chat";
const COLLECTION = "platform_mcp_bot_chat_tickets";
const TICKET_LIFETIME_MS = 15 * 60 * 1000;

export type PlatformBotSurface = "slack" | "webex";
export type SlackReviewThread = { channel_id: string; thread_ts: string };
export type PlatformBotReviewScope = {
  surface: PlatformBotSurface;
  conversation_id: string;
  agent_id: string;
  shared?: true;
};
type BotChatTicket = PlatformBotReviewScope & {
  _id: string;
  subject: string;
  bearer_hash: string;
  expires_at: Date;
};

export function isBotAgentOwner(session: ResourceAuthzSession, agent: Record<string, unknown> | null): boolean {
  return Boolean(session.sub && agent?.owner_subject === session.sub && agent.config_driven !== true);
}

export async function requireBotAgentOwner(session: ResourceAuthzSession, agentId: string) {
  const agent = await readDynamicAgentConfig(session, agentId);
  if (!isBotAgentOwner(session, { ...agent })) {
    throw new ApiError("Only the current agent owner can decide this change.", 403);
  }
  await requireAgentPermission(session, agentId, "manage");
  await requireAgentPermission(session, agentId, "write");
  return agent;
}

function botChatKind(conversation: Conversation, surface: PlatformBotSurface): "direct" | "shared" | null {
  if (surface === "webex") {
    return conversation.metadata?.webex_is_direct === true ? "direct"
      : conversation.metadata?.webex_is_direct === false ? "shared" : null;
  }
  const channel = conversation.metadata?.channel_id;
  if (conversation.metadata?.channel_type === "dm") {
    return channel === undefined || (typeof channel === "string" && channel.startsWith("D")) ? "direct" : null;
  }
  return typeof channel === "string" && /^[CG][A-Z\d]+$/.test(channel) &&
    typeof conversation.metadata?.thread_ts === "string" ? "shared" : null;
}

function linkedBot(surface: PlatformBotSurface) {
  const client = surface === "slack"
    ? process.env.KEYCLOAK_BOT_CLIENT_ID?.trim() || "caipe-slack-bot"
    : process.env.KEYCLOAK_WEBEX_BOT_CLIENT_ID?.trim() || "caipe-webex-bot";
  const configuredAudience = surface === "slack"
    ? process.env.KEYCLOAK_BOT_AUDIENCE?.trim()
    : process.env.KEYCLOAK_WEBEX_BOT_AUDIENCE?.trim();
  return { client, audience: configuredAudience || process.env.CAIPE_PLATFORM_AUDIENCE?.trim() || "caipe-platform" };
}

export async function authenticatePlatformBot(token: string, url: string, surface: PlatformBotSurface) {
  const bot = linkedBot(surface);
  if (bot.client === process.env.OIDC_CLIENT_ID) return null;
  const request = new NextRequest(url, { headers: { Authorization: `Bearer ${token}` } });
  const auth = await getAuthFromBearerOrSession(request, { strictOidcBearer: true, linkedBot: bot });
  const session = auth.session;
  return session.authMethod === "bearer" && session.principalType === "oidc_user" &&
    session.authorizedParty === bot.client && session.isAuthorized === true &&
    !session.isServiceAccount && session.sub ? auth : null;
}

export async function authorizePlatformBotDecision(
  request: NextRequest, surface: PlatformBotSurface, conversationId: string, slackThread?: SlackReviewThread,
) {
  const bearer = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!bearer) throw new ApiError("A linked bot account is required.", 401);
  const identity = await authenticatePlatformBot(bearer, request.url, surface);
  if (!identity) throw new ApiError("A linked bot account is required.", 403);
  const conversation = await (await getCollection<Conversation>("conversations")).findOne({
    _id: conversationId,
    client_type: surface,
    source: { $ne: "autonomous" },
    deleted_at: null,
  });
  const agentId = conversation && getAgentId(conversation);
  const kind = conversation && botChatKind(conversation, surface);
  if (!conversation || !agentId || !kind || (kind === "direct" && conversation.owner_subject !== identity.session.sub)) {
    throw new ApiError("The review chat was not found.", 404);
  }
  if (slackThread && (conversation.metadata?.channel_id !== slackThread.channel_id ||
      conversation.metadata?.thread_ts !== slackThread.thread_ts)) {
    throw new ApiError("This button belongs to a different Slack thread.", 403);
  }
  if (kind === "shared" || slackThread) await requireBotAgentOwner(identity.session, agentId);
  if (surface === "webex" && (await verifyWebexAssistantContext(request, {
    authenticatedUser: identity, subject: identity.session.sub, bearerToken: bearer,
  }, conversation)).kind !== (kind === "direct" ? "direct" : "group")) {
    throw new ApiError("Confirm the change in the original thread.", 403);
  }
  const scope: PlatformBotReviewScope = { surface, conversation_id: conversationId, agent_id: agentId,
    ...(kind === "shared" && { shared: true }) };
  return { identity, scope };
}

/** Admit linked callers after the stream's agent-use and conversation checks. */
export async function issuePlatformBotChatTicket(
  request: Request,
  auth: AuthResult,
  conversation: Conversation,
  body: Record<string, unknown>,
): Promise<string | undefined> {
  const surface = conversation.client_type;
  const session = auth.authenticatedUser?.session;
  const agentId = getAgentId(conversation);
  if ((surface !== "slack" && surface !== "webex") || !auth.subject || !auth.bearerToken ||
      auth.isServiceAccount || session?.authMethod !== "bearer" ||
      session.authorizedParty !== linkedBot(surface).client ||
      conversation.source === "autonomous" ||
      !agentId || agentId !== body.agent_id) return;

  const kind = botChatKind(conversation, surface);
  if (!kind || (kind === "direct" && conversation.owner_subject !== auth.subject)) return;
  if (surface === "slack") {
    const context = body.client_context as Record<string, unknown> | undefined;
    if (context?.source !== "slack" || context.channel_type !== (kind === "direct" ? "dm" : "channel") ||
        (kind === "shared" && context.interaction_type !== "mention")) return;
  }
  if (surface === "webex" && kind === "shared" &&
      (body.client_context as Record<string, unknown> | undefined)?.interaction_type !== "mention") return;

  try {
    const verified = await authenticatePlatformBot(auth.bearerToken, request.url, surface);
    if (verified?.session.sub !== auth.subject) return;
    if (kind === "shared") await requireBotAgentOwner(verified.session, agentId);
    if (surface === "webex" &&
        (await verifyWebexAssistantContext(request, auth, conversation)).kind !== (kind === "direct" ? "direct" : "group")) return;

    const ticket = randomOpaqueSecret(32, "hex");
    const collection = await getCollection<BotChatTicket>(COLLECTION);
    await collection.insertOne({
      _id: opaqueSecretDigest(ticket),
      surface,
      subject: auth.subject,
      conversation_id: conversation._id,
      agent_id: agentId,
      ...(kind === "shared" && { shared: true }),
      bearer_hash: opaqueSecretDigest(auth.bearerToken),
      expires_at: new Date(Date.now() + TICKET_LIFETIME_MS),
    });
    return ticket;
  } catch {
    // Existing chat stays available when the prompt-specific admission fails.
    return;
  }
}

export async function resolvePlatformBotChatTicket(ticket: string, bearer: string) {
  if (!/^[0-9a-f]{64}$/.test(ticket)) return null;
  const collection = await getCollection<BotChatTicket>(COLLECTION);
  return collection.findOne({
    _id: opaqueSecretDigest(ticket),
    bearer_hash: opaqueSecretDigest(bearer),
    expires_at: { $gt: new Date() },
  });
}

export function isPlatformBotTool(name: unknown): boolean {
  return name === "inspect_platform_resource" || name === "propose_platform_change" || name === "list_platform_resources" ||
    name === "get_platform_change";
}

export function isPlatformBotCall(
  ticket: PlatformBotReviewScope,
  name: unknown,
  input: Record<string, unknown>,
): boolean {
  if (name === "get_platform_change") return true;
  const knowledge = input.kind === "rag_collection" || input.kind === "rag_web_source";
  const currentAgent = input.kind === "agent" && input.resource_id === ticket.agent_id;
  if (name === "list_platform_resources") return (!ticket.shared && knowledge) || input.kind === "model";
  if (name === "inspect_platform_resource") return currentAgent || (!ticket.shared && knowledge);
  if (name !== "propose_platform_change" || input.clone_from_agent_id != null) return false;
  if (knowledge && input.operation === "create") return input.resource_id == null;
  if (input.operation !== "update" || (!currentAgent && input.kind !== "rag_collection")) return false;
  if (input.expected_revision !== undefined) {
    return typeof input.expected_revision === "string" && /^[a-f0-9]{64}$/.test(input.expected_revision);
  }
  const changes = input.changes;
  return ticket.shared === true && currentAgent && !!changes && typeof changes === "object" &&
    Object.hasOwn(changes, "append_prompt_instruction");
}
