import type { NextRequest } from "next/server";

import { ApiError, getAuthFromBearerOrSession, successResponse, withErrorHandler } from "@/lib/api-middleware";
import { getCollection, isMongoDBConfigured } from "@/lib/mongodb";
import { isSlackConnector } from "@/lib/slack-connector.server";
import type { Conversation } from "@/types/mongodb";

// The connector needs the original agent before it can select a route identity.
// This lookup grants no access to chat history or to the agent itself.
export const POST = withErrorHandler(async (request: NextRequest) => {
  const { session } = await getAuthFromBearerOrSession(request);
  if (!isSlackConnector(session)) throw new ApiError("Slack connector credentials required", 403);
  if (!isMongoDBConfigured) throw new ApiError("Conversation storage unavailable", 503);

  const body = await request.json().catch(() => null);
  const { workspaceId, channelId, threadTs } = body ?? {};
  if (typeof workspaceId !== "string" || !workspaceId.trim() || workspaceId.length > 200 ||
      typeof channelId !== "string" || !/^[CG][A-Z0-9]{1,199}$/.test(channelId) ||
      typeof threadTs !== "string" || !/^\d{1,20}\.\d{1,20}$/.test(threadTs)) {
    throw new ApiError("A Slack workspace, channel and thread are required", 400);
  }

  // A collision with an unrelated or deleted record must never look like a fresh thread.
  const conversation = await (await getCollection<Conversation>("conversations")).findOne(
    { idempotency_key: threadTs },
    { projection: {
      client_type: 1, deleted_at: 1, source: 1, participants: 1, "metadata.channel_id": 1, "metadata.channel_type": 1,
      "metadata.workspace_id": 1, "metadata.thread_ts": 1, "metadata.thread_owner_agent_id": 1,
    } },
  );
  if (!conversation) return successResponse({ agentId: null });

  const { metadata } = conversation;
  const agentId = conversation.participants?.find(participant => participant.type === "agent")?.id;
  if (conversation.client_type !== "slack" || conversation.deleted_at || conversation.source === "autonomous" ||
      metadata?.channel_id !== channelId || metadata.thread_ts !== threadTs || metadata.channel_type === "dm" ||
      (metadata.workspace_id !== undefined && metadata.workspace_id !== workspaceId) ||
      typeof agentId !== "string" || !agentId.trim() ||
      (metadata.thread_owner_agent_id && metadata.thread_owner_agent_id !== agentId)) {
    throw new ApiError("Slack thread ownership could not be verified", 403);
  }
  return successResponse({ agentId });
});
