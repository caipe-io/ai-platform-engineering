import { randomUUID } from "node:crypto";
import { MongoServerError, type ObjectId } from "mongodb";

import { ApiError } from "@/lib/api-error";
import type {
  WebexRouteEscalationConfig,
  WebexRouteSideConfig,
  WebexSpaceAgentRoute,
} from "@/types/webex-rebac";
import type { RouteSuggestionReceipt } from "@/lib/route-suggestion-receipts.server";

import { getRbacCollection } from "./mongo-collections";
import { webexWorkspaceRef } from "./webex-space-grant-store";

export interface WebexSpaceAgentRouteDocument extends WebexSpaceAgentRoute {
  _id?: ObjectId | string;
  applied_suggestion_ids?: RouteSuggestionReceipt[];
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
}

function routeId(botId: string, workspaceId: string, spaceId: string): string {
  return JSON.stringify([botId, webexWorkspaceRef(workspaceId), spaceId]);
}

function routeTimestamp(route: WebexSpaceAgentRouteDocument): string {
  return String(route.updated_at ?? route.created_at ?? "");
}

function routeUpdate(
  key: { bot_id: string; workspace_id: string; space_id: string },
  route: WebexSpaceAgentRouteInput,
  actor: string,
  revision: string,
  now: string,
) {
  const binding = { ...key, agent_id: route.agent_id.trim() };
  const sameBinding = {
    $and: [
      { $eq: ["$status", "active"] },
      ...Object.entries(binding).map(([field, value]) => ({
        $eq: [`$${field}`, { $literal: value }],
      })),
    ],
  };
  const set = {
    ...binding,
    enabled: route.enabled ?? true,
    priority: route.priority ?? 100,
    source_type: "manual",
    status: "active",
    suggestion_revision: revision,
    updated_by: actor,
    updated_at: now,
  };
  return [{ $set: {
    ...Object.fromEntries(Object.entries(set).map(([field, value]) => [field, { $literal: value }])),
    users: route.users ? { $literal: route.users } : "$$REMOVE",
    bots: route.bots ? { $literal: route.bots } : "$$REMOVE",
    escalation: route.escalation ? { $literal: route.escalation } : "$$REMOVE",
    created_by: { $ifNull: ["$created_by", { $literal: route.created_by ?? actor }] },
    created_at: { $ifNull: ["$created_at", now] },
    feedback_suggestions: route.feedback_suggestions ?? {
      $cond: [sameBinding, { $ifNull: ["$feedback_suggestions", false] }, false],
    },
    channel_instructions: { $cond: [sameBinding, "$channel_instructions", "$$REMOVE"] },
    applied_suggestion_ids: { $cond: [sameBinding, "$applied_suggestion_ids", "$$REMOVE"] },
  } }];
}

export async function listWebexSpaceAgentRoutes(
  workspaceId: string,
  spaceId: string,
  botId?: string,
): Promise<WebexSpaceAgentRouteDocument[]> {
  const collection = await getRbacCollection<WebexSpaceAgentRouteDocument>("webexSpaceAgentRoutes");
  const workspaceRef = webexWorkspaceRef(workspaceId);
  const rows = await collection
    .find({
      workspace_id: workspaceRef,
      space_id: spaceId,
      ...(botId ? { bot_id: botId } : {}),
      status: "active",
    }, { projection: { applied_suggestion_ids: 0 } })
    .sort({ bot_id: 1, updated_at: -1, created_at: -1 })
    .toArray();

  // Older writers included agent_id in the upsert key and could leave more
  // than one row for a bot/space. Read the newest row until a subsequent save
  // removes the duplicates.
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

  const id = routeId(botId, workspaceRef, spaceId);
  await collection.updateOne(
    { _id: id } as never,
    routeUpdate(key, activeRoutes[0], actor, randomUUID(), now),
    { upsert: true }
  );
  await collection.deleteMany({ ...key, _id: { $ne: id } } as never);

  return listWebexSpaceAgentRoutes(workspaceRef, spaceId, botId);
}

export async function stageWebexSpaceRouteMutation(
  workspaceId: string,
  spaceId: string,
  botId: string,
  decision: { route?: WebexSpaceAgentRouteInput; agentId?: string },
  actor: string,
) {
  const collection = await getRbacCollection<WebexSpaceAgentRouteDocument>("webexSpaceAgentRoutes");
  const key = { workspace_id: webexWorkspaceRef(workspaceId), space_id: spaceId, bot_id: botId };
  const rows = await collection.find({
    ...key, ...(decision.agentId && { agent_id: decision.agentId }),
  }).toArray();
  rows.sort((left, right) => routeTimestamp(right).localeCompare(routeTimestamp(left)));
  const revision = randomUUID();
  const now = new Date().toISOString();
  const changed: { id: ObjectId | string; previous?: (typeof rows)[number]; removed?: boolean }[] = [];
  const rollback = async () => {
    await Promise.all(changed.map(({ id, previous }) => {
      const owned = { _id: id, suggestion_revision: revision };
      return previous
        ? collection.replaceOne(owned, previous.status === "revoked"
          ? previous : { ...previous, suggestion_revision: randomUUID() })
        : collection.deleteOne(owned);
    }));
  };
  const route = decision.route;
  const primary = route && (rows.find((row) => row.status === "active") ?? rows[0]);
  const conflict = () => new ApiError("Webex route changed. Reload the space and try again.", 409);
  try {
    for (const previous of rows) {
      const removed = previous !== primary;
      changed.push({ id: previous._id, previous, removed });
      const result = await collection.updateOne({
        _id: previous._id,
        agent_id: previous.agent_id,
        status: previous.status,
        suggestion_revision: previous.suggestion_revision === undefined ? { $exists: false } : previous.suggestion_revision,
        updated_at: previous.updated_at === undefined ? { $exists: false } : previous.updated_at,
      }, removed
        // Keep a revision to distinguish this removal from any later write.
        ? { $set: { status: "revoked", suggestion_revision: revision, updated_by: actor, updated_at: now } }
        : routeUpdate(key, route!, actor, revision, now));
      if (!result.matchedCount) throw conflict();
    }
    if (route && !primary) {
      const id = routeId(botId, key.workspace_id, spaceId);
      changed.push({ id });
      await collection.updateOne(
        { _id: id, suggestion_revision: revision },
        routeUpdate(key, route, actor, revision, now),
        { upsert: true },
      );
    }
  } catch (error) {
    await rollback();
    if (error instanceof MongoServerError && error.code === 11000) throw conflict();
    throw error;
  }

  return {
    removed: changed.some(({ previous, removed }) => removed && previous?.status !== "revoked"),
    rollback,
    async complete() {
      await Promise.all(changed.filter(({ removed }) => removed).map(({ id }) =>
        collection.deleteOne({ _id: id, status: "revoked", suggestion_revision: revision })
      )).catch((error: unknown) =>
        console.warn("Could not remove revoked Webex routes", error instanceof Error ? error.name : error)
      );
    },
  };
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
