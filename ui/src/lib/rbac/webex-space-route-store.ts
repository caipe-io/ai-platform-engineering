import { randomUUID } from "node:crypto";

import type {
  WebexRouteEscalationConfig,
  WebexRouteSideConfig,
  WebexSpaceAgentRoute,
} from "@/types/webex-rebac";

import { getRbacCollection } from "./mongo-collections";
import { webexWorkspaceRef } from "./webex-space-grant-store";

export interface WebexSpaceAgentRouteDocument extends WebexSpaceAgentRoute {
  applied_suggestion_ids?: string[];
}

export interface WebexSpaceAgentRouteInput {
  bot_id?: string;
  workspace_id: string;
  space_id: string;
  agent_id: string;
  enabled?: boolean;
  priority?: number;
  users?: WebexRouteSideConfig;
  bots?: WebexRouteSideConfig;
  escalation?: WebexRouteEscalationConfig;
  feedback_suggestions?: boolean;
  created_by?: string;
  restore_feedback?: Pick<WebexSpaceAgentRouteDocument, "channel_instructions" | "applied_suggestion_ids">;
}

function routeId(botId: string, workspaceId: string, spaceId: string): string {
  return JSON.stringify([botId, webexWorkspaceRef(workspaceId), spaceId]);
}

function routeTimestamp(route: WebexSpaceAgentRouteDocument): string {
  return String(route.updated_at ?? route.created_at ?? "");
}

export async function listWebexSpaceAgentRoutes(
  workspaceId: string,
  spaceId: string,
  botId?: string,
  includeReceipts = false,
): Promise<WebexSpaceAgentRouteDocument[]> {
  const collection = await getRbacCollection<WebexSpaceAgentRouteDocument>("webexSpaceAgentRoutes");
  const workspaceRef = webexWorkspaceRef(workspaceId);
  const rows = await collection
    .find({
      workspace_id: workspaceRef,
      space_id: spaceId,
      ...(botId ? { bot_id: botId } : {}),
      status: "active",
    }, includeReceipts ? undefined : { projection: { applied_suggestion_ids: 0 } })
    .sort({ bot_id: 1, updated_at: -1, created_at: -1 })
    .toArray();

  // Older writers included agent_id in the upsert key and could leave more
  // than one row for a bot/space. Read the newest row only while a subsequent
  // save converges storage to the canonical one-row key.
  const newestByBot = new Map<string, WebexSpaceAgentRouteDocument>();
  for (const row of rows as WebexSpaceAgentRouteDocument[]) {
    const current = newestByBot.get(row.bot_id);
    if (!current || routeTimestamp(row) > routeTimestamp(current)) {
      newestByBot.set(row.bot_id, row);
    }
  }
  return Array.from(newestByBot.values());
}

export async function replaceWebexSpaceAgentRoutes(
  workspaceId: string,
  spaceId: string,
  botId: string,
  routes: WebexSpaceAgentRouteInput[],
  actor: string
): Promise<WebexSpaceAgentRouteDocument[]> {
  const collection = await getRbacCollection<WebexSpaceAgentRouteDocument>("webexSpaceAgentRoutes");
  const now = new Date().toISOString();
  const workspaceRef = webexWorkspaceRef(workspaceId);
  const activeRoutes = routes.filter((route) => route.agent_id.trim());
  if (activeRoutes.length > 1) {
    throw new Error("A Webex bot can have only one agent route per space");
  }

  const key = { bot_id: botId, workspace_id: workspaceRef, space_id: spaceId };
  if (activeRoutes.length === 0) {
    await collection.deleteMany(key as never);
    return [];
  }

  const route = activeRoutes[0];
  const agentId = route.agent_id.trim();
  const id = routeId(botId, workspaceRef, spaceId);
  // An approval belongs to the stored binding even if it races an admin save.
  const sameBinding = {
    $and: [
      { $eq: ["$status", "active"] },
      ...Object.entries({ ...key, agent_id: agentId }).map(([field, value]) => ({
        $eq: [`$${field}`, { $literal: value }],
      })),
    ],
  };
  const preserveFeedback = (field: string, replacement?: string | string[]) => ({
    $cond: [sameBinding, `$${field}`, replacement === undefined ? "$$REMOVE" : { $literal: replacement }],
  });
  const set = {
    ...key,
    agent_id: agentId,
    enabled: route.enabled ?? true,
    priority: route.priority ?? 100,
    source_type: "manual",
    status: "active",
    suggestion_revision: randomUUID(),
    updated_by: actor,
    updated_at: now,
  };
  await collection.updateOne(
    { _id: id } as never,
    [{ $set: {
      ...Object.fromEntries(Object.entries(set).map(([field, value]) => [field, { $literal: value }])),
      users: route.users ? { $literal: route.users } : "$$REMOVE",
      bots: route.bots ? { $literal: route.bots } : "$$REMOVE",
      escalation: route.escalation ? { $literal: route.escalation } : "$$REMOVE",
      created_by: { $ifNull: ["$created_by", { $literal: route.created_by ?? actor }] },
      created_at: { $ifNull: ["$created_at", now] },
      feedback_suggestions: route.feedback_suggestions ?? {
        $cond: [sameBinding, { $ifNull: ["$feedback_suggestions", false] }, false],
      },
      channel_instructions: preserveFeedback("channel_instructions", route.restore_feedback?.channel_instructions),
      applied_suggestion_ids: preserveFeedback("applied_suggestion_ids", route.restore_feedback?.applied_suggestion_ids),
    } }],
    { upsert: true }
  );
  await collection.deleteMany({ ...key, _id: { $ne: id } } as never);

  return listWebexSpaceAgentRoutes(workspaceRef, spaceId, botId);
}

export async function clearWebexSpaceRouteInstructions(
  workspaceId: string,
  spaceId: string,
  botId: string,
  agentId: string,
  revision: string,
  actor: string,
): Promise<boolean> {
  const collection = await getRbacCollection<WebexSpaceAgentRouteDocument>("webexSpaceAgentRoutes");
  const result = await collection.updateOne(
    {
      workspace_id: webexWorkspaceRef(workspaceId),
      space_id: spaceId,
      bot_id: botId,
      agent_id: agentId,
      status: "active",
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

export async function deleteWebexSpaceAgentRoute(
  workspaceId: string,
  spaceId: string,
  botId: string,
  agentId: string
): Promise<boolean> {
  const normalizedAgentId = agentId.trim();
  if (!normalizedAgentId) return false;

  const collection = await getRbacCollection<WebexSpaceAgentRouteDocument>("webexSpaceAgentRoutes");
  const workspaceRef = webexWorkspaceRef(workspaceId);
  const result = await collection.deleteMany({
    workspace_id: workspaceRef,
    space_id: spaceId,
    bot_id: botId,
    agent_id: normalizedAgentId,
  } as never);
  return (result.deletedCount ?? 0) > 0;
}

// assisted-by Codex Codex-sonnet-4-6
export async function deleteWebexSpaceAgentRoutes(
  workspaceId: string,
  spaceId: string,
  botId?: string,
): Promise<number> {
  const collection = await getRbacCollection<WebexSpaceAgentRouteDocument>("webexSpaceAgentRoutes");
  const workspaceRef = webexWorkspaceRef(workspaceId);
  const result = await collection.deleteMany({
    workspace_id: workspaceRef,
    space_id: spaceId,
    ...(botId ? { bot_id: botId } : {}),
  } as never);
  return result.deletedCount ?? 0;
}
