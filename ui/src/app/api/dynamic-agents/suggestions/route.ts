import { randomUUID } from "node:crypto";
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
import { assertPlatformSecretFree, platformResourceRevision, platformSafeView } from "@/lib/platform-resource-state.server";
import { suggestionCollection, type SuggestionRecord } from "@/lib/feedback-suggestions.server";
import {
  appendSlackSuggestionRouteInstruction,
  readSlackSuggestionRouteReceipt,
  resolveSlackSuggestionRoute,
} from "@/lib/slack-suggestion-route.server";
import {
  appendWebexSuggestionRouteInstruction,
  readWebexSuggestionRouteReceipt,
  resolveWebexSuggestionRoute,
} from "@/lib/webex-suggestion-route.server";
import { AGENT_SUGGESTION_INSTRUCTION_MAX_LENGTH, type AgentSuggestion } from "@/types/agent-suggestion";

async function ownerIdentity(request: NextRequest) {
  if (request.headers.has("authorization") || isUnsafeRbacBypassEnabled()) throw unavailable();
  const identity = await getAuthFromBearerOrSession(request);
  if (identity.session.authMethod !== "session") throw unavailable();
  if (request.method !== "GET") {
    const origin = originFromNextAuthUrl();
    const site = request.headers.get("sec-fetch-site");
    if (!origin || request.headers.get("origin") !== origin || (site && site !== "same-origin")) {
      throw new ApiError("Use your signed-in browser on the same origin", 403);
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

async function reviewBinding(row: SuggestionRecord) {
  if (row.source === "web" || (row.source === "webex" && row.direct)) return null;
  const { workspaceId, channelId, agentId } = row;
  if (row.source === "webex") {
    const route = await resolveWebexSuggestionRoute(workspaceId, channelId, agentId, row.botId);
    if (!route) throw unavailable();
    return {
      channelId, revision: route.revision, instructions: route.channel_instructions,
      receipt: (id: string) => readWebexSuggestionRouteReceipt(workspaceId, channelId, agentId, row.botId, id),
      append: (text: string, actor: string, id: string) => appendWebexSuggestionRouteInstruction(route, text, actor, id),
    };
  }
  const route = await resolveSlackSuggestionRoute(workspaceId, channelId, agentId);
  if (!route || route.service_account_sub !== row.serviceAccount) throw unavailable();
  return {
    channelId, revision: route.revision, instructions: route.channel_instructions,
    receipt: (id: string) => readSlackSuggestionRouteReceipt(workspaceId, channelId, agentId, id),
    append: (text: string, actor: string, id: string) => appendSlackSuggestionRouteInstruction(route, text, actor, id),
  };
}

async function reviewTarget(row: SuggestionRecord, identity: Identity) {
  const agent = await requireBotAgentOwner(identity.session, row.agentId);
  const route = await reviewBinding(row);
  const agentRevision = platformResourceRevision("agent", { ...agent });
  const revision = (id: string) => opaqueSecretDigest(JSON.stringify([id, route?.revision, agentRevision]));
  return { agent, route, revision, agentRevision };
}

export const GET = withErrorHandler(async (request: NextRequest) => {
  const identity = await ownerIdentity(request);
  const id = request.nextUrl.searchParams.get("id");
  const agentId = request.nextUrl.searchParams.get("agentId");
  const suggestions = await suggestionCollection();
  const rows = suggestions.find({
    ownerSubject: identity.actor.subject, expiresAt: { $gt: new Date() },
    ...(agentId && { agentId }), ...(id ? { _id: id } : { status: { $in: ["pending", "proposed"] } }),
  }).sort({ createdAt: -1, _id: -1 }).batchSize(50);

  const globalAvailable = Boolean(platformMcpOrigin());
  const targets = new Map<string, ReturnType<typeof reviewTarget>>();
  const visible: AgentSuggestion[] = [];
  // Resolved proposals and revoked bindings do not count toward the visible page.
  for await (const row of rows) {
    try {
      if (!id && row.status === "proposed") {
        if (!row.changeId || !globalAvailable) continue;
        const proposal = await readPlatformChange(row.changeId, identity.actor, { ...identity, request });
        if (proposal.status !== "pending") continue;
      }
      const key = JSON.stringify(row.source === "web" ? ["web", row.agentId] : [
        row.source, row.workspaceId, row.channelId, row.agentId,
        ...(row.source === "webex" ? [row.botId, row.direct] : [row.serviceAccount]),
      ]);
      if (!targets.has(key)) targets.set(key, reviewTarget(row, identity));
      const { agent, route, revision } = await targets.get(key)!;
      visible.push({
        id: row._id, agentId: row.agentId, agentName: agent.name, source: row.source ?? "slack", channelId: route?.channelId,
        createdAt: row.createdAt.toISOString(), status: row.status, changeId: row.changeId,
        revision: revision(row._id), globalAvailable,
        correction: id ? row.correction : "", instruction: id ? row.instruction : "",
        channelInstructions: id ? route?.instructions ?? "" : "",
      });
      if (visible.length === 50) break;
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
    const pending = { ...filter, status: "pending" as const };
    const row = await suggestions.findOne(pending);
    if (!row) throw conflict();
    const current = await reviewTarget(row, identity);
    if (action === "apply_channel" && !current.route) throw new ApiError("This feedback has no channel or space", 400);
    const receipt = await current.route?.receipt(id);
    if (receipt) {
      const saved = await suggestions.updateOne(pending, {
        $set: { status: "applied", ...(receipt.instruction !== null && { instruction: receipt.instruction }) },
        ...(row.changeId && { $unset: { changeId: "" } }),
      });
      if (!saved.matchedCount || action !== "apply_channel" || receipt.instruction !== instruction) throw conflict();
      return privateResponse({});
    }

    let changeId = row.changeId;
    if (row.changeId) {
      const previous = await readPlatformChange(row.changeId, identity.actor, { ...identity, request }).catch(error => {
        if (error instanceof ApiError && error.statusCode === 404) return null;
        throw error;
      });
      if (previous) {
        const prompt = previous.diff?.system_prompt;
        if (previous.kind !== "agent" || previous.operation !== "update" || previous.resource_id !== row.agentId ||
          typeof prompt?.before !== "string" || prompt.after !== `${prompt.before}\n\n${row.instruction}`) throw conflict();
        const saved = await suggestions.updateOne({ ...pending, changeId: row.changeId, instruction: row.instruction }, {
          $set: { status: "proposed" },
        });
        if (!saved.matchedCount || action !== "propose_global" || row.instruction !== instruction) throw conflict();
        requirePlatformBrowserApproval(request, identity.session);
        return privateResponse({ changeId: row.changeId });
      }
      // A timed-out insert can still commit. Keep the reservation bound to its original decision.
      if (action !== "propose_global" || row.instruction !== instruction) throw conflict();
    }

    if (current.revision(id) !== revision) throw conflict();
    if (action === "apply_channel") {
      const saved = await current.route?.append(instruction, identity.actor.subject, id);
      if (!saved) throw conflict();
    } else if (action === "propose_global") {
      requirePlatformBrowserApproval(request, identity.session);
      if (!current.agent.system_prompt?.trim()) throw new ApiError("Configure an agent prompt first", 400);
      const prompt = `${current.agent.system_prompt}\n\n${instruction}`;
      if (platformSafeView(prompt) !== prompt) {
        throw new ApiError("The proposed prompt cannot be shown in full. Edit it in the agent settings.", 409);
      }
      const change = validatePlatformChangeInput({
        kind: "agent", operation: "update", resource_id: row.agentId, expected_revision: current.agentRevision,
        reason: "Apply an owner-reviewed chat correction to this agent across all conversations.",
        changes: { system_prompt: prompt },
      });
      if (!changeId) {
        changeId = `chg_${randomUUID()}`;
        const reservation = await suggestions.updateOne({ ...pending, changeId: { $exists: false } }, {
          $set: { changeId, instruction },
        });
        if (!reservation.matchedCount) throw conflict();
      }
      await createPlatformChange({ ...identity, ...change, request }, changeId);
    }
    const status = action === "apply_channel" ? "applied" : changeId ? "proposed" : "dismissed";
    const updated = await suggestions.updateOne({
      ...pending, ...(changeId ? { changeId, instruction } : { changeId: { $exists: false } }),
    }, {
      $set: { status, ...(action !== "dismiss" && { instruction }) },
    });
    if (!updated.matchedCount) throw conflict();
    return privateResponse({ changeId });
  });
});
