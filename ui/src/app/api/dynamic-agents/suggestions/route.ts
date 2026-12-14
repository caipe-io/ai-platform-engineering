import type { NextRequest } from "next/server";

import { withAgentMutationLock } from "@/lib/agent-mutation-lock";
import { ApiError, getAuthFromBearerOrSession, successResponse, withErrorHandler } from "@/lib/api-middleware";
import { opaqueSecretDigest } from "@/lib/auth/opaque-secret";
import { createPlatformChange, platformActor, readPlatformChange, requirePlatformBrowserApproval, validatePlatformChangeInput } from "@/lib/platform-changes.server";
import { platformJsonBody } from "@/lib/platform-http.server";
import { requireBotAgentOwner } from "@/lib/platform-mcp/bot-chat.server";
import { platformMcpOrigin } from "@/lib/platform-mcp/config";
import { isUnsafeRbacBypassEnabled } from "@/lib/rbac/bypass";
import { originFromNextAuthUrl } from "@/lib/request-origin";
import { assertPlatformSecretFree, platformResourceRevision } from "@/lib/platform-resource-state.server";
import { suggestionCollection, type SuggestionRecord } from "@/lib/slack-feedback-suggestions.server";
import {
  appendSlackSuggestionRouteInstruction,
  resolveSlackSuggestionRoute,
  slackSuggestionRouteInstructionApplied,
} from "@/lib/slack-suggestion-route.server";
import { AGENT_SUGGESTION_INSTRUCTION_MAX_LENGTH, type AgentSuggestion } from "@/types/agent-suggestion";

async function ownerIdentity(request: NextRequest) {
  if (request.headers.has("authorization") || isUnsafeRbacBypassEnabled()) throw unavailable();
  const identity = await getAuthFromBearerOrSession(request);
  if (identity.session.authMethod !== "session") throw unavailable();
  if (request.method !== "GET") {
    const origin = originFromNextAuthUrl();
    const site = request.headers.get("sec-fetch-site");
    if (!origin || request.headers.get("origin") !== origin || (site && site !== "same-origin")) {
      throw new ApiError("Use your signed-in CAIPE browser on the same origin", 403);
    }
  }
  return { ...identity, actor: platformActor(identity.user, identity.session) };
}

type Identity = Awaited<ReturnType<typeof ownerIdentity>>;

function privateResponse(data: unknown) {
  const response = successResponse(data);
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}

function unavailable() {
  return new ApiError("Suggestion unavailable", 404);
}

function conflict() {
  return new ApiError("This review has changed. Reload the suggestion before deciding.", 409);
}

async function reviewTarget(row: SuggestionRecord, identity: Identity) {
  const agent = await requireBotAgentOwner(identity.session, row.agentId);
  const route = await resolveSlackSuggestionRoute(row.workspaceId, row.channelId, row.agentId);
  if (!route || route.service_account_sub !== row.serviceAccount) throw unavailable();
  const agentRevision = platformResourceRevision("agent", { ...agent });
  const revision = (id: string) => opaqueSecretDigest(JSON.stringify([id, route.revision, agentRevision]));
  return { agent, route, revision, agentRevision };
}

export const GET = withErrorHandler(async (request: NextRequest) => {
  const identity = await ownerIdentity(request);
  const id = request.nextUrl.searchParams.get("id");
  const agentId = request.nextUrl.searchParams.get("agentId");
  const suggestions = await suggestionCollection();
  const rows = await suggestions.find({
    ownerSubject: identity.actor.subject, expiresAt: { $gt: new Date() },
    ...(agentId && { agentId }), ...(id ? { _id: id } : { status: { $in: ["pending", "proposed"] } }),
  }).sort({ createdAt: -1 }).limit(50).toArray();

  const globalAvailable = Boolean(platformMcpOrigin());
  const targets = new Map<string, ReturnType<typeof reviewTarget>>();
  const visible: AgentSuggestion[] = [];
  for (const row of rows) {
    try {
      if (!id && row.status === "proposed") {
        if (!row.changeId || !globalAvailable) continue;
        const proposal = await readPlatformChange(row.changeId, identity.actor, { ...identity, request });
        if (proposal.status !== "pending") continue;
      }
      const key = JSON.stringify([row.workspaceId, row.channelId, row.agentId, row.serviceAccount]);
      if (!targets.has(key)) targets.set(key, reviewTarget(row, identity));
      const { agent, route, revision } = await targets.get(key)!;
      visible.push({
        id: row._id, agentId: row.agentId, agentName: agent.name, channelId: row.channelId,
        createdAt: row.createdAt.toISOString(), status: row.status, changeId: row.changeId,
        revision: revision(row._id), globalAvailable,
        correction: id ? row.correction : "", instruction: id ? row.instruction : "",
        channelInstructions: id ? route.channel_instructions : "",
      });
    } catch (error) {
      // Revoked routes and transferred agents disappear from the old owner's inbox.
      if (!(error instanceof ApiError) || ![403, 404].includes(error.statusCode)) throw error;
    }
  }
  return privateResponse(visible);
});

export const POST = withErrorHandler(async (request: NextRequest) => {
  const identity = await ownerIdentity(request);
  const body = await platformJsonBody(request, 8192);
  const { id, action, revision } = body;
  if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id) || typeof revision !== "string" ||
      (action !== "dismiss" && action !== "apply_channel" && action !== "propose_global")) {
    throw new ApiError("Invalid suggestion decision", 400);
  }
  const instruction = typeof body.instruction === "string" ? body.instruction.trim() : "";
  if (action !== "dismiss") {
    if (!instruction || instruction.length > AGENT_SUGGESTION_INSTRUCTION_MAX_LENGTH) {
      throw new ApiError("Enter a short instruction to append", 400);
    }
    assertPlatformSecretFree(instruction);
  }
  const suggestions = await suggestionCollection();
  const filter = { _id: id, ownerSubject: identity.actor.subject, expiresAt: { $gt: new Date() } };
  const target = await suggestions.findOne(filter, { projection: { agentId: 1 } });
  if (!target) throw unavailable();

  // Serialize decisions with agent edits and transfers, including a competing dismissal.
  return withAgentMutationLock(target.agentId, async () => {
    const row = await suggestions.findOne({ ...filter, status: "pending" });
    if (!row) throw conflict();
    const current = await reviewTarget(row, identity);
    const applied = await slackSuggestionRouteInstructionApplied(row.workspaceId, row.channelId, row.agentId, id);
    let changeId: string | undefined;
    if (!applied) {
      if (current.revision(id) !== revision) throw conflict();
      if (action === "apply_channel") {
        const saved = await appendSlackSuggestionRouteInstruction(current.route, instruction, identity.actor.subject, id);
        if (!saved) throw conflict();
      } else if (action === "propose_global") {
        requirePlatformBrowserApproval(request, identity.session);
        if (!current.agent.system_prompt?.trim()) throw new ApiError("Configure an agent prompt first", 400);
        const change = validatePlatformChangeInput({
          kind: "agent", operation: "update", resource_id: row.agentId, expected_revision: current.agentRevision,
          reason: "Apply an owner-reviewed Slack correction to this agent in all channels.",
          changes: { system_prompt: `${current.agent.system_prompt}\n\n${instruction}` },
        });
        const proposal = await createPlatformChange({ ...identity, ...change, request });
        changeId = proposal.change_id;
      }
    }
    const status = applied || action === "apply_channel" ? "applied" : changeId ? "proposed" : "dismissed";
    const updated = await suggestions.updateOne({ ...filter, status: "pending" }, {
      $set: { status, ...(changeId && { changeId }), ...(!applied && action !== "dismiss" && { instruction }) },
    });
    if (!updated.matchedCount || (applied && action !== "apply_channel")) throw conflict();
    return privateResponse({ changeId });
  });
});
