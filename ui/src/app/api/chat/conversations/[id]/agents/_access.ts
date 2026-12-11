import { NextRequest, NextResponse } from "next/server";

import { authorizeConversationReadAccess } from "@/app/api/v1/chat/_conversation-authz";
import { authenticateChatStreamRequest } from "@/app/api/v1/chat/_stream-auth";
import { findAgenticAppAssistantStream } from "@/lib/agentic-apps/assistant-stream";
import { ApiError, validateConversationId } from "@/lib/api-middleware";
import { isImplicitConversationOwner } from "@/lib/rbac/conversation-implicit-authz";
import { getAgentId } from "@/types/a2a";

export type ChatAgentsContext = { params: Promise<{ id: string }> };

/** Resolves the caller and whether they may manage this chat's joined agents. */
export async function authorizeChatAgents(request: NextRequest, id: string) {
  const auth = await authenticateChatStreamRequest(request);
  if (auth instanceof NextResponse) return auth;
  if (!validateConversationId(id)) throw new ApiError("Invalid conversation ID", 400);
  const access = await authorizeConversationReadAccess(auth, id);
  if (access.denial) return access.denial;
  const conversation = access.conversation;
  const canManage = isImplicitConversationOwner({ sub: auth.subject }, auth.email ?? "", conversation) &&
    conversation.source !== "autonomous" && !conversation.deleted_at &&
    conversation.client_type === "webui" && !findAgenticAppAssistantStream(getAgentId(conversation) ?? "");
  return { auth, conversation, canManage };
}
