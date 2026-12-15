import { randomUUID } from "node:crypto";

import { ApiError } from "@/lib/api-error";
import { getRbacCollection } from "@/lib/rbac/mongo-collections";
import { readOpenFgaTuples } from "@/lib/rbac/openfga";
import type { SlackChannelAgentRouteDocument } from "@/lib/rbac/slack-channel-route-store";
import { pendingRouteSuggestionReceipts, routeSuggestionReceipt, type RouteSuggestionReceipt } from "@/lib/route-suggestion-receipts.server";
import { getBySub } from "@/lib/service-accounts";
import { callSlackBotAdmin } from "@/lib/slack-bot-admin";
import { SLACK_CHANNEL_INSTRUCTIONS_MAX_LENGTH } from "@/types/slack-rebac";

export interface SlackSuggestionRoute {
  workspace_id: string;
  channel_id: string;
  agent_id: string;
  service_account_sub: string;
  channel_instructions: string;
  revision: string;
}

function routeKey(workspaceId: string, channelId: string, agentId: string) {
  const workspace = workspaceId.trim();
  if (!workspace || workspace === "unknown" || !channelId.trim() || !agentId.trim()) return null;
  const configuredTeam = process.env.SLACK_WORKSPACE_ID?.trim();
  const alias = process.env.SLACK_WORKSPACE_ALIAS?.trim();
  return {
    workspace_id: workspace === configuredTeam && alias ? alias : workspace,
    channel_id: channelId.trim(),
    agent_id: agentId.trim(),
  };
}

async function loadSlackSuggestionRoute(
  workspaceId: string,
  channelId: string,
  agentId: string,
): Promise<{ route: SlackSuggestionRoute; receipts?: RouteSuggestionReceipt[] } | null> {
  const key = routeKey(workspaceId, channelId, agentId);
  if (!key) return null;
  const collection = await getRbacCollection<SlackChannelAgentRouteDocument>("slackChannelAgentRoutes");
  const route = await collection.findOne({
    ...key,
    status: "active",
    enabled: { $ne: false },
    feedback_suggestions: true,
    "execution_identity.mode": "service_account",
  });
  const serviceAccountSub = route?.execution_identity?.service_account_sub?.trim();
  if (!route?.suggestion_revision || !serviceAccountSub) return null;

  const tuple = {
    user: `slack_channel:${key.workspace_id}--${key.channel_id}`,
    relation: "user",
    object: `agent:${key.agent_id}`,
  };
  const [account, grants] = await Promise.all([
    getBySub(serviceAccountSub),
    readOpenFgaTuples({ tuple, pageSize: 1 }),
  ]);
  if (account?.status !== "active" || grants.tuples.length === 0) return null;

  return {
    route: {
      ...key,
      service_account_sub: serviceAccountSub,
      channel_instructions: route.channel_instructions ?? "",
      revision: route.suggestion_revision,
    },
    receipts: route.applied_suggestion_ids,
  };
}

export async function resolveSlackSuggestionRoute(
  workspaceId: string,
  channelId: string,
  agentId: string,
): Promise<SlackSuggestionRoute | null> {
  return (await loadSlackSuggestionRoute(workspaceId, channelId, agentId))?.route ?? null;
}

export async function reloadSlackSuggestionRoute(workspaceId: string, channelId: string): Promise<void> {
  try {
    await callSlackBotAdmin("/admin/slack/routes/reload", {
      method: "POST",
      body: { workspace_id: workspaceId, channel_id: channelId },
      signal: AbortSignal.timeout(1500),
    });
  } catch (error) {
    console.warn("Slack route cache reload failed", error instanceof Error ? error.message : error);
  }
}

export async function readSlackSuggestionRouteReceipt(
  workspaceId: string,
  channelId: string,
  agentId: string,
  suggestionId: string,
) {
  const key = routeKey(workspaceId, channelId, agentId);
  if (!key) return undefined;
  const collection = await getRbacCollection<SlackChannelAgentRouteDocument>("slackChannelAgentRoutes");
  const route = await collection.findOne(
    { ...key, $or: [{ applied_suggestion_ids: suggestionId }, { "applied_suggestion_ids.id": suggestionId }] },
    { projection: { applied_suggestion_ids: 1 } },
  );
  return routeSuggestionReceipt(route?.applied_suggestion_ids, suggestionId);
}

export async function appendSlackSuggestionRouteInstruction(
  route: SlackSuggestionRoute,
  instruction: string,
  actor: string,
  suggestionId: string,
): Promise<boolean> {
  const { workspace_id, channel_id, agent_id } = route;
  const readReceipt = () => readSlackSuggestionRouteReceipt(workspace_id, channel_id, agent_id, suggestionId);
  const text = instruction.trim();
  const receipt = await readReceipt();
  if (receipt) return receipt.instruction === text;

  const binding = await loadSlackSuggestionRoute(workspace_id, channel_id, agent_id);
  if (!binding || binding.route.revision !== route.revision || binding.route.service_account_sub !== route.service_account_sub) {
    return (await readReceipt())?.instruction === text;
  }
  const current = binding.route;

  if (!text) throw new ApiError("Channel instruction is required", 400);
  const channelInstructions = [current.channel_instructions.trim(), text].filter(Boolean).join("\n\n");
  if (channelInstructions.length > SLACK_CHANNEL_INSTRUCTIONS_MAX_LENGTH) {
    throw new ApiError(`Channel instructions exceed ${SLACK_CHANNEL_INSTRUCTIONS_MAX_LENGTH} characters`, 409);
  }

  const receipts = await pendingRouteSuggestionReceipts(binding.receipts);
  const collection = await getRbacCollection<SlackChannelAgentRouteDocument>("slackChannelAgentRoutes");
  const result = await collection.updateOne(
    {
      workspace_id: current.workspace_id,
      channel_id: current.channel_id,
      agent_id: current.agent_id,
      status: "active",
      enabled: { $ne: false },
      feedback_suggestions: true,
      "execution_identity.mode": "service_account",
      "execution_identity.service_account_sub": current.service_account_sub,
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
  await reloadSlackSuggestionRoute(current.workspace_id, current.channel_id);
  return true;
}
