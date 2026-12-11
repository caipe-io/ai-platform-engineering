import { NextRequest, NextResponse } from "next/server";

import { ApiError, withErrorHandler } from "@/lib/api-middleware";
import { getHarnessConversationStatus } from "@/lib/harness-gateway";
import { getCollection } from "@/lib/mongodb";
import { deleteConversationParticipant } from "@/lib/rbac/conversation-participants";
import { getAgentId } from "@/types/a2a";
import type { Conversation } from "@/types/mongodb";

import { authorizeChatAgents } from "../_access";

type Context = { params: Promise<{ id: string; agentId: string }> };

const AGENT_ID_PATTERN = /^[A-Za-z0-9._-]{1,192}$/;

/**
 * Removes a joined agent from the chat. Removal is idempotent: the roster entry
 * goes first so the agent gets no further work, then its participant record.
 */
export const DELETE = withErrorHandler(async (request: NextRequest, context: Context) => {
  const { id, agentId } = await context.params;
  const access = await authorizeChatAgents(request, id);
  if (access instanceof NextResponse) return access;
  if (!access.canManage) throw new ApiError("Only this chat's owner can remove agents from it.", 403);
  if (!AGENT_ID_PATTERN.test(agentId)) throw new ApiError("Invalid agent ID", 400);
  const { auth, conversation } = access;

  const primaryId = getAgentId(conversation);
  if (primaryId) {
    const statusResponse = await getHarnessConversationStatus(auth, { agentId: primaryId, conversationId: conversation._id });
    if (statusResponse) {
      if (!statusResponse.ok) return statusResponse;
      const status = (await statusResponse.json()).data?.status;
      if (status && status !== "idle") throw new ApiError("Finish or stop the current response before removing an agent.", 409);
    }
  }

  const conversations = await getCollection<Conversation>("conversations");
  await conversations.updateOne(
    { _id: conversation._id },
    { $pull: { coordination_agents: { agent_id: agentId } }, $set: { updated_at: new Date() } },
  );
  try {
    await deleteConversationParticipant(conversation._id, agentId);
  } catch (error) {
    console.error("[chat-agents] participant delete failed", { conversationId: conversation._id, agentId, error });
    throw new ApiError("The agent was removed from this chat, but its access record could not be cleared. Try again.", 503, "PARTICIPANT_DELETE_FAILED");
  }
  return new NextResponse(null, { status: 204 });
});
