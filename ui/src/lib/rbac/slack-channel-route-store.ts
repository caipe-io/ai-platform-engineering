import { randomUUID } from "node:crypto";

import type {
SlackChannelAgentRoute,
SlackRouteEscalationConfig,
SlackRouteExecutionIdentity,
SlackRouteSideConfig,
} from "@/types/slack-rebac";
import type { RouteSuggestionReceipt } from "@/lib/route-suggestion-receipts.server";

import { getRbacCollection } from "./mongo-collections";
import { slackWorkspaceRef } from "./slack-channel-grant-store";

export interface SlackChannelAgentRouteDocument extends SlackChannelAgentRoute {
  applied_suggestion_ids?: RouteSuggestionReceipt[];
}

export interface SlackChannelAgentRouteInput {
  workspace_id: string;
  channel_id: string;
  agent_id: string;
  enabled?: boolean;
  priority?: number;
  users?: SlackRouteSideConfig;
  bots?: SlackRouteSideConfig;
  escalation?: SlackRouteEscalationConfig;
  /**
   * Per-route execution identity. Omitted/undefined === { mode: "obo_user" }.
   * Backward-compatible: existing docs without this field default to obo_user at read time.
   */
  execution_identity?: SlackRouteExecutionIdentity;
  feedback_suggestions?: boolean;
  created_by?: string;
}

/**
 * Default execution_identity for existing docs that predate this field.
 * Backward-compatible: omitted field === { mode: "obo_user" }.
 */
function normalizeRoute(doc: SlackChannelAgentRouteDocument): SlackChannelAgentRouteDocument {
  const execution_identity = doc.execution_identity ?? { mode: "obo_user" };
  const serviceAccount = execution_identity.mode === "service_account" && Boolean(execution_identity.service_account_sub?.trim());
  return {
    ...doc,
    execution_identity,
    feedback_suggestions: serviceAccount && doc.feedback_suggestions === true,
    channel_instructions: serviceAccount ? doc.channel_instructions : undefined,
  };
}

export async function listSlackChannelAgentRoutes(
  workspaceId: string,
  channelId: string
): Promise<SlackChannelAgentRouteDocument[]> {
  const collection = await getRbacCollection<SlackChannelAgentRouteDocument>("slackChannelAgentRoutes");
  const workspaceRef = slackWorkspaceRef(workspaceId);
  const rows = await collection
    .find(
      { workspace_id: workspaceRef, channel_id: channelId, status: "active" },
      { projection: { applied_suggestion_ids: 0 } },
    )
    .sort({ priority: 1, agent_id: 1 })
    .toArray();
  return (rows as SlackChannelAgentRouteDocument[]).map(normalizeRoute);
}

export async function replaceSlackChannelAgentRoutes(
  workspaceId: string,
  channelId: string,
  routes: SlackChannelAgentRouteInput[],
  actor: string
): Promise<SlackChannelAgentRouteDocument[]> {
  const collection = await getRbacCollection<SlackChannelAgentRouteDocument>("slackChannelAgentRoutes");
  const now = new Date().toISOString();
  const workspaceRef = slackWorkspaceRef(workspaceId);
  const activeAgentIds = Array.from(
    new Set(routes.map((route) => route.agent_id.trim()).filter(Boolean))
  );

  await collection.updateMany(
    {
      workspace_id: workspaceRef,
      channel_id: channelId,
      status: "active",
      agent_id: { $nin: activeAgentIds },
    } as never,
    {
      $set: { status: "revoked", updated_by: actor, updated_at: now, suggestion_revision: randomUUID() },
      $unset: { feedback_suggestions: "", channel_instructions: "" },
    }
  );

  for (const route of routes) {
    const key = { workspace_id: workspaceRef, channel_id: channelId, agent_id: route.agent_id };
    const unset: Record<string, ""> = {};
    if (!route.users) unset.users = "";
    if (!route.bots) unset.bots = "";
    if (!route.escalation) unset.escalation = "";
    const executionIdentity: SlackRouteExecutionIdentity =
      route.execution_identity ?? { mode: "obo_user" };
    const set = {
      ...key,
      enabled: route.enabled ?? true,
      priority: route.priority ?? 100,
      ...(route.users ? { users: route.users } : {}),
      ...(route.bots ? { bots: route.bots } : {}),
      ...(route.escalation ? { escalation: route.escalation } : {}),
      execution_identity: executionIdentity,
      suggestion_revision: randomUUID(),
      source_type: "manual" as const,
      status: "active" as const,
      created_by: route.created_by ?? actor,
      created_at: now,
      updated_by: actor,
      updated_at: now,
    };
    if (executionIdentity.mode === "service_account" && executionIdentity.service_account_sub?.trim()) {
      // Compare the stored identity in the write so a concurrent approval cannot survive a rotation.
      const sameServiceAccount = { $and: [
        { $eq: ["$status", "active"] },
        { $eq: ["$execution_identity.mode", "service_account"] },
        { $eq: ["$execution_identity.service_account_sub", { $literal: executionIdentity.service_account_sub }] },
      ] };
      const fieldsToUnset = Object.keys(unset);
      await collection.updateOne(key, [
        { $set: {
          ...Object.fromEntries(Object.entries(set).map(([field, value]) => [field, { $literal: value }])),
          feedback_suggestions: route.feedback_suggestions ?? { $cond: [sameServiceAccount, "$feedback_suggestions", "$$REMOVE"] },
          channel_instructions: { $cond: [sameServiceAccount, "$channel_instructions", "$$REMOVE"] },
        } },
        ...(fieldsToUnset.length ? [{ $unset: fieldsToUnset }] : []),
      ], { upsert: true });
    } else {
      await collection.updateOne(key, {
        $set: set,
        $unset: { ...unset, feedback_suggestions: "", channel_instructions: "" },
      }, { upsert: true });
    }
  }

  return listSlackChannelAgentRoutes(workspaceRef, channelId);
}

export async function clearSlackChannelRouteInstructions(
  workspaceId: string,
  channelId: string,
  agentId: string,
  revision: string,
  actor: string,
): Promise<boolean> {
  const collection = await getRbacCollection<SlackChannelAgentRouteDocument>("slackChannelAgentRoutes");
  const result = await collection.updateOne(
    {
      workspace_id: slackWorkspaceRef(workspaceId),
      channel_id: channelId,
      agent_id: agentId,
      status: "active",
      "execution_identity.mode": "service_account",
      suggestion_revision: revision,
    },
    {
      $unset: { channel_instructions: "" },
      $set: {
        suggestion_revision: randomUUID(),
        updated_by: actor,
        updated_at: new Date().toISOString(),
      },
    },
  );
  return result.modifiedCount === 1;
}

export async function deleteSlackChannelAgentRoute(
  workspaceId: string,
  channelId: string,
  agentId: string
): Promise<boolean> {
  const collection = await getRbacCollection<SlackChannelAgentRouteDocument>("slackChannelAgentRoutes");
  const workspaceRef = slackWorkspaceRef(workspaceId);
  const result = await collection.deleteOne({
    workspace_id: workspaceRef,
    channel_id: channelId,
    agent_id: agentId,
  } as never);
  return result.deletedCount > 0;
}

// Hard-delete every route document for a channel, regardless of status. Used
// when offboarding a channel entirely; the per-agent revoke/upsert reconcile
// in replaceSlackChannelAgentRoutes does not apply here because the channel
// itself is going away.
export async function deleteSlackChannelAgentRoutes(
  workspaceId: string,
  channelId: string
): Promise<number> {
  const collection = await getRbacCollection<SlackChannelAgentRouteDocument>("slackChannelAgentRoutes");
  const workspaceRef = slackWorkspaceRef(workspaceId);
  const result = await collection.deleteMany({
    workspace_id: workspaceRef,
    channel_id: channelId,
  } as never);
  return result.deletedCount ?? 0;
}
