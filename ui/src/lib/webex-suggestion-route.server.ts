import { randomUUID } from "node:crypto";

import { ApiError } from "@/lib/api-error";
import { getRbacCollection } from "@/lib/rbac/mongo-collections";
import { readOpenFgaTuples } from "@/lib/rbac/openfga";
import { webexBotInstallationAgentTuple } from "@/lib/rbac/webex-bot-openfga";
import { webexWorkspaceRef } from "@/lib/rbac/webex-space-grant-store";
import type { WebexSpaceAgentRouteDocument } from "@/lib/rbac/webex-space-route-store";
import { pendingRouteSuggestionReceipts, routeSuggestionReceipt, type RouteSuggestionReceipt } from "@/lib/route-suggestion-receipts.server";
import { callWebexBotAdmin } from "@/lib/webex-bot-admin";
import { WEBEX_SPACE_INSTRUCTIONS_MAX_LENGTH } from "@/types/webex-rebac";

export interface WebexSuggestionRoute {
  workspace_id: string;
  space_id: string;
  agent_id: string;
  bot_id: string;
  channel_instructions: string;
  revision: string;
}

function routeKey(workspaceId: string, spaceId: string, agentId: string, botId: string) {
  const workspace = workspaceId.trim();
  const workspaceRef = webexWorkspaceRef(workspace);
  if (!workspace || workspace === "unknown" || workspaceRef === "unknown" ||
    !spaceId.trim() || !agentId.trim() || !botId.trim()) return null;
  if (workspace !== workspaceRef && workspace !== process.env.WEBEX_WORKSPACE_ID?.trim()) return null;
  return {
    workspace_id: workspaceRef,
    space_id: spaceId.trim(),
    agent_id: agentId.trim(),
    bot_id: botId.trim(),
  };
}

async function loadWebexSuggestionRoute(
  workspaceId: string,
  spaceId: string,
  agentId: string,
  botId: string,
): Promise<{ route: WebexSuggestionRoute; receipts?: RouteSuggestionReceipt[] } | null> {
  const key = routeKey(workspaceId, spaceId, agentId, botId);
  if (!key) return null;
  const collection = await getRbacCollection<WebexSpaceAgentRouteDocument>("webexSpaceAgentRoutes");
  const route = await collection.findOne({
    workspace_id: key.workspace_id,
    space_id: key.space_id,
    bot_id: key.bot_id,
    status: "active",
    enabled: { $ne: false },
  }, {
    sort: { updated_at: -1, created_at: -1, priority: 1, agent_id: 1 },
  });
  if (route?.agent_id !== key.agent_id || route.feedback_suggestions !== true || !route.suggestion_revision) {
    return null;
  }

  const tuple = webexBotInstallationAgentTuple(key.bot_id, key.workspace_id, key.space_id, key.agent_id);
  const grants = await readOpenFgaTuples({ tuple, pageSize: 1 });
  if (!grants.tuples.some(({ key: grant }) =>
    grant.user === tuple.user && grant.relation === tuple.relation && grant.object === tuple.object
  )) return null;

  return {
    route: {
      ...key,
      channel_instructions: route.channel_instructions ?? "",
      revision: route.suggestion_revision,
    },
    receipts: route.applied_suggestion_ids,
  };
}

export async function resolveWebexSuggestionRoute(
  workspaceId: string,
  spaceId: string,
  agentId: string,
  botId: string,
): Promise<WebexSuggestionRoute | null> {
  return (await loadWebexSuggestionRoute(workspaceId, spaceId, agentId, botId))?.route ?? null;
}

export async function reloadWebexSuggestionRoute(workspaceId: string, spaceId: string, botId: string): Promise<void> {
  try {
    await callWebexBotAdmin("/admin/webex/routes/reload", {
      method: "POST",
      body: { workspace_id: webexWorkspaceRef(workspaceId), space_id: spaceId, bot_id: botId },
      signal: AbortSignal.timeout(1500),
    });
  } catch (error) {
    console.warn("Webex route cache reload failed", error instanceof Error ? error.message : error);
  }
}

export async function readWebexSuggestionRouteReceipt(
  workspaceId: string,
  spaceId: string,
  agentId: string,
  botId: string,
  suggestionId: string,
) {
  const key = routeKey(workspaceId, spaceId, agentId, botId);
  if (!key) return undefined;
  const collection = await getRbacCollection<WebexSpaceAgentRouteDocument>("webexSpaceAgentRoutes");
  const route = await collection.findOne(
    { ...key, $or: [{ applied_suggestion_ids: suggestionId }, { "applied_suggestion_ids.id": suggestionId }] },
    { projection: { applied_suggestion_ids: 1 } },
  );
  return routeSuggestionReceipt(route?.applied_suggestion_ids, suggestionId);
}

export async function appendWebexSuggestionRouteInstruction(
  route: WebexSuggestionRoute,
  instruction: string,
  actor: string,
  suggestionId: string,
): Promise<boolean> {
  const { workspace_id, space_id, agent_id, bot_id } = route;
  const readReceipt = () => readWebexSuggestionRouteReceipt(workspace_id, space_id, agent_id, bot_id, suggestionId);
  const text = instruction.trim();
  const receipt = await readReceipt();
  if (receipt) return receipt.instruction === text;

  const binding = await loadWebexSuggestionRoute(workspace_id, space_id, agent_id, bot_id);
  if (!binding || binding.route.revision !== route.revision) return (await readReceipt())?.instruction === text;
  const current = binding.route;

  if (!text) throw new ApiError("Space instruction is required", 400);
  const channelInstructions = [current.channel_instructions.trim(), text].filter(Boolean).join("\n\n");
  if (channelInstructions.length > WEBEX_SPACE_INSTRUCTIONS_MAX_LENGTH) {
    throw new ApiError(`Space instructions exceed ${WEBEX_SPACE_INSTRUCTIONS_MAX_LENGTH} characters`, 409);
  }

  const receipts = await pendingRouteSuggestionReceipts(binding.receipts);
  const collection = await getRbacCollection<WebexSpaceAgentRouteDocument>("webexSpaceAgentRoutes");
  const result = await collection.updateOne(
    {
      workspace_id: current.workspace_id,
      space_id: current.space_id,
      agent_id: current.agent_id,
      bot_id: current.bot_id,
      status: "active",
      enabled: { $ne: false },
      feedback_suggestions: true,
      suggestion_revision: current.revision,
      applied_suggestion_ids: { $ne: suggestionId },
      "applied_suggestion_ids.id": { $ne: suggestionId },
    },
    {
      $set: {
        channel_instructions: channelInstructions,
        suggestion_revision: randomUUID(),
        updated_by: actor,
        updated_at: new Date().toISOString(),
        applied_suggestion_ids: [...receipts, { id: suggestionId, instruction: text }],
      },
    },
  );
  if (result.modifiedCount !== 1) return (await readReceipt())?.instruction === text;
  await reloadWebexSuggestionRoute(current.workspace_id, current.space_id, current.bot_id);
  return true;
}
