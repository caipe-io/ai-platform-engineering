/**
 * POST /api/v1/chat/invoke: Harness Gateway entry point with persisted API turns.
 *
 * Body: { message, conversation_id, agent_id, trace_id?, client_context? }
 * Response: JSON { success, content, agent_id, conversation_id, trace_id }
 */

import { getCollection, isMongoDBConfigured } from "@/lib/mongodb";
import {
  invokeHarnessGatewayRun,
  getHarnessGatewayNativeThread,
  resolveHarnessGatewayTarget,
} from "@/lib/harness-gateway";
import { createAuthzTraceContext } from "@/lib/rbac/authz-tracing";
import { requireAgentUsePermission } from "@/lib/rbac/openfga-agent-authz";
import type { Conversation } from "@/types/mongodb";
import type { Document } from "mongodb";
import { NextRequest, NextResponse } from "next/server";
import { v4 as uuidv4 } from "uuid";
import {
authorizeConversationWriteAccess,
resolveConversationRuntimeId,
} from "../_conversation-authz";
import {
  authenticateRequest,
  getDynamicAgentsConfig,
  proxyJSONRequest,
} from "../_helpers";

export const runtime = "nodejs";
export const maxDuration = 300; // 5 minutes - invoke runs the full agent loop

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function compactMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(metadata).filter(([, value]) => value !== undefined),
  );
}

async function persistInvokeMessages(
  body: Record<string, unknown>,
  ownerUserId: string,
  response: Response,
): Promise<void> {
  if (!isMongoDBConfigured) return;

  const conversationId = stringValue(body.conversation_id);
  const userContent = String(body.message || "").trim();
  if (!conversationId || !userContent) return;

  const conversations = await getCollection<Conversation>("conversations");
  const conversation = await conversations.findOne(
    { _id: conversationId },
    { projection: { client_type: 1, owner_id: 1, source: 1 } },
  );
  if (!conversation || (conversation.client_type !== "api" && conversation.source !== "api")) {
    return;
  }
  const ownerId = conversation.owner_id || ownerUserId;

  let result: Record<string, unknown> | null = null;
  try {
    const parsed = await response.json();
    result = objectValue(parsed);
  } catch (error) {
    console.warn("[invoke] API response was not JSON; skipping message persistence", error);
    return;
  }

  const agentId = stringValue(body.agent_id);
  const traceId = stringValue(body.trace_id) || stringValue(result.trace_id) || uuidv4();
  const turnId = `turn-${traceId}`;
  const succeeded = result.success !== false && response.ok;
  if (!succeeded) return;
  const assistantContent =
    stringValue(result.content) ||
    stringValue(result.error) ||
    "";

  const messages = await getCollection<Document>("messages");
  const userCreatedAt = new Date();
  const assistantCreatedAt = new Date(userCreatedAt.getTime() + 1);
  let agentName = agentId;
  if (agentId) {
    const agents = await getCollection<{ _id: string; name?: string }>("dynamic_agents");
    const agent = await agents.findOne(
      { _id: agentId },
      { projection: { _id: 1, name: 1 } },
    );
    agentName = agent?.name || agentId;
  }
  const commonMetadata = {
    turn_id: turnId,
    source: "api",
    trace_id: traceId,
    agent_id: agentId,
    agent_name: agentName,
  };
  const messageMetadata = compactMetadata(commonMetadata);

  await messages.updateOne(
    { conversation_id: conversationId, message_id: `${turnId}-user` },
    {
      $set: {
        content: userContent,
        metadata: {
          ...messageMetadata,
          is_final: true,
        },
        updated_at: userCreatedAt,
      },
      $setOnInsert: {
        message_id: `${turnId}-user`,
        conversation_id: conversationId,
        role: "user",
        created_at: userCreatedAt,
        ...(ownerId && {
          owner_id: ownerId,
          sender_email: ownerId,
          sender_name: ownerId,
        }),
      },
    },
    { upsert: true },
  );

  if (assistantContent) {
    await messages.updateOne(
      { conversation_id: conversationId, message_id: `${turnId}-assistant` },
      {
        $set: {
          content: assistantContent,
          metadata: {
            ...messageMetadata,
            is_final: true,
            turn_status: succeeded ? "done" : "interrupted",
          },
          updated_at: assistantCreatedAt,
        },
        $setOnInsert: {
          message_id: `${turnId}-assistant`,
          conversation_id: conversationId,
          role: "assistant",
          created_at: assistantCreatedAt,
          ...(ownerId && { owner_id: ownerId }),
        },
      },
      { upsert: true },
    );
  }

  const totalMessages = await messages.countDocuments({ conversation_id: conversationId });
  await conversations.updateOne(
    { _id: conversationId },
    {
      $set: {
        updated_at: assistantCreatedAt,
        "metadata.total_messages": totalMessages,
          },
    },
  );
}

export async function POST(request: NextRequest): Promise<Response> {
  const traceContext = createAuthzTraceContext(request.headers.get("traceparent"));

  // Parse body
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { success: false, error: "Invalid request body" },
      { status: 400 },
    );
  }

  if (!body.message || !body.conversation_id || !body.agent_id) {
    return NextResponse.json(
      { success: false, error: "Missing required fields: message, conversation_id, agent_id" },
      { status: 400 },
    );
  }

  // Interactive caller (session cookie or Bearer token).
  const authResult = await authenticateRequest(request);
  if (authResult instanceof NextResponse) return authResult;
  authResult.traceparent = traceContext.traceparent;

  const authzResponse = await requireAgentUsePermission({
    subject: authResult.subject,
    agentId: body.agent_id,
    email: authResult.email,
    tenantId: authResult.tenantId,
    traceparent: traceContext.traceparent,
    isServiceAccount: authResult.isServiceAccount,
  });
  if (authzResponse) return authzResponse;

  const conversationAuthz = await authorizeConversationWriteAccess(
    authResult,
    String(body.conversation_id),
    body.agent_id,
  );
  if (conversationAuthz.denial) return conversationAuthz.denial;

  body = {
    ...body,
    conversation_id: await resolveConversationRuntimeId(
      conversationAuthz.conversation,
    ),
  };

  const target = await resolveHarnessGatewayTarget(String(body.agent_id), {
    subject: authResult.subject, conversationId: String(body.conversation_id),
  });
  if (target instanceof NextResponse) return target;
  let response: Response;
  if (target.kind === "harness_engine") {
    response = await invokeHarnessGatewayRun(body, authResult, request.signal, target.harnessId);
  } else {
    const daConfig = getDynamicAgentsConfig();
    if (daConfig instanceof NextResponse) return daConfig;
    const nativeId = await getHarnessGatewayNativeThread(String(body.agent_id), authResult.subject, String(body.conversation_id));
    response = await proxyJSONRequest(
      `${daConfig.dynamicAgentsUrl}/api/v1/chat/invoke`,
      JSON.stringify({ ...body, conversation_id: nativeId }),
      authResult,
      "[invoke]",
    );
  }

  // The non-streaming API has no browser store to persist its transcript.
  // Keep the BFF message collection aligned so API conversations are readable
  // and can continue through the web chat surface.
  try {
    await persistInvokeMessages(
      body,
      authResult.email,
      response.clone(),
    );
  } catch (error) {
    console.error("[invoke] Failed to persist API invoke messages:", error);
  }

  return response;
}
