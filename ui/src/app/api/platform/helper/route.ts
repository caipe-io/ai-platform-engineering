import { randomUUID } from "node:crypto";
import { after, type NextRequest } from "next/server";

import { formatAgUiSseFrame } from "@/lib/agui-sse-format";
import { ApiError, withErrorHandler } from "@/lib/api-middleware";
import { opaqueSecretDigest, randomOpaqueSecret } from "@/lib/auth/opaque-secret";
import { getConfig } from "@/lib/config";
import { getDynamicAgentsConfig, proxySSEStream } from "@/lib/da-proxy";
import { getCollection } from "@/lib/mongodb";
import {
  parsePlatformResourceId,
  parsePlatformResourceKind,
  readPlatformChange,
} from "@/lib/platform-changes.server";
import { HELPER_CONVERSATION_ID, beginHelperHistoryTurn, redactHelperText, requireHelperSession, resumeHelperHistoryTurn, titleFirstHelperTurn } from "@/lib/platform-helper-history.server";
import { MAX_HELPER_JSON_BYTES, parseHelperImages } from "@/lib/platform-helper-attachments.server";
import { sanitizeHelperChatIssues } from "@/lib/platform-helper-chat-issues";
import { assertActiveHelperConversation } from "@/lib/platform-helper-lifecycle.server";
import { helperPageLabel } from "@/lib/platform-helper-page-context";
import { platformJsonBody } from "@/lib/platform-http.server";
import { isPlatformChangeId, platformReviewCommandId } from "@/lib/platform-mcp/change-id";
import { readPlatformHelperEnabled } from "@/lib/platform-mcp/helper-settings.server";
import { helperNavigationTargets } from "@/lib/product-tour-catalog";
import { consume } from "@/lib/server/ai-assist-rate-limit";
import { generateConversationTitle } from "@/lib/server/conversation-title.server";
import { readPlatformLlm } from "@/lib/server/platform-llm.server";
import { redactHelperStream } from "./stream";

const TURN_ID = /^[a-z0-9_-]{1,128}$/i;
const MAX_MESSAGE_LENGTH = 4000;
const TICKET_TTL_MS = 30_000;
const TICKET_COLLECTION = "platform_helper_turn_tickets";

function safeFocus(value: unknown, screenText: (value: string) => string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  try {
    const kind = parsePlatformResourceKind(Reflect.get(value, "kind"));
    const resource_id = parsePlatformResourceId(Reflect.get(value, "resource_id"));
    if (screenText(resource_id) === resource_id) return { kind, resource_id };
  } catch (error) {
    if (!(error instanceof ApiError) || error.statusCode !== 400) throw error;
  }
}

export const POST = withErrorHandler(async (request: NextRequest) => {
  const { actor, accessToken, email, userContextHeader, user, session } = await requireHelperSession(request);

  const rate = consume(actor.subject, "platform-helper");
  if (!rate.allowed) {
    const error = new ApiError("The helper is receiving too many requests. Try again shortly.", 429);
    error.retryAfterSeconds = rate.retryAfterSec;
    throw error;
  }

  const body = await platformJsonBody(request, MAX_HELPER_JSON_BYTES);
  const screenText = (value: string) => redactHelperText(value, accessToken);
  const images = parseHelperImages(body.files, screenText);
  const resumeId = isPlatformChangeId(body.resume_change_id) ? body.resume_change_id : undefined;
  if (body.resume_change_id !== undefined && (!resumeId || !body.turn_id || body.message !== undefined || images.length)) {
    throw new ApiError("Resume a Helper review with its turn and proposal IDs.", 400);
  }
  if (resumeId === undefined &&
      (typeof body.message !== "string" || (!body.message.trim() && !images.length) || body.message.length > MAX_MESSAGE_LENGTH)) {
    throw new ApiError("Send a message to the helper of at most 4,000 characters.", 400);
  }
  if (typeof body.conversation_id !== "string" || !HELPER_CONVERSATION_ID.test(body.conversation_id) ||
      (body.turn_id !== undefined && (typeof body.turn_id !== "string" || !TURN_ID.test(body.turn_id)))) {
    throw new ApiError("Invalid helper conversation or turn ID.", 400);
  }
  const message = typeof body.message === "string" ? body.message.trim() : "";
  const conversation_id = body.conversation_id.toLowerCase();
  const turn_id = typeof body.turn_id === "string" ? body.turn_id : randomUUID();
  const changeId = platformReviewCommandId(message);
  if (changeId) {
    if (images.length) throw new ApiError("Send the review command without attachments.", 400);
    const proposal = await readPlatformChange(changeId, actor, { user, session, request });
    const saveReply = await beginHelperHistoryTurn(actor.subject, conversation_id, turn_id, screenText(message));
    const content = "Here is the requested proposal.";
    await saveReply({ content, changeIds: [changeId] });
    after(() => titleFirstHelperTurn({ subject: actor.subject, conversation_id, turn_id },
      async () => "Review proposed change",
    ).catch(() => console.warn("[platform helper] Could not update the conversation title")));
    const toolCallId = `${turn_id}-proposal`;
    const messageId = `${turn_id}-assistant`;
    const frames = [
      formatAgUiSseFrame("RUN_STARTED", { threadId: conversation_id, runId: turn_id }),
      formatAgUiSseFrame("TOOL_CALL_START", { toolCallId, toolCallName: "propose_platform_change" }),
      formatAgUiSseFrame("TOOL_CALL_RESULT", {
        tool_call_id: toolCallId, content: JSON.stringify({ change_id: changeId, status: proposal.status }),
      }),
      formatAgUiSseFrame("TOOL_CALL_END", { toolCallId }),
      formatAgUiSseFrame("TEXT_MESSAGE_START", { messageId, role: "assistant" }),
      formatAgUiSseFrame("TEXT_MESSAGE_CONTENT", { messageId, delta: content }),
      formatAgUiSseFrame("TEXT_MESSAGE_END", { messageId }),
      formatAgUiSseFrame("RUN_FINISHED", { threadId: conversation_id, runId: turn_id }),
    ];
    return new Response(frames.join(""), {
      headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform" },
    });
  }
  const pageId = typeof body.page_id === "string" ? body.page_id : undefined;
  const page = helperPageLabel(pageId);
  const focus = safeFocus(body.focused_resource, screenText);
  const issues = body.page_id === "/chat/[uuid]" ? sanitizeHelperChatIssues(body.chat_issues, screenText) : [];

  const model = await readPlatformLlm();
  if (!model) {
    throw new ApiError(
      "The Helper needs a Platform LLM. Ask an administrator to select one in Admin → Platform configuration → Defaults.",
      503,
      "PLATFORM_LLM_NOT_CONFIGURED",
    );
  }
  const config = getDynamicAgentsConfig();
  if (config instanceof Response) return config;
  const ticket = randomOpaqueSecret(32, "hex");
  const turn = {
    _id: opaqueSecretDigest(ticket),
    bearer_hash: opaqueSecretDigest(accessToken),
    subject: actor.subject,
    model,
    app_name: getConfig("appName").trim().slice(0, 100) || "Platform",
    ...(resumeId ? { resume_change_id: resumeId } : { message: screenText(message).slice(0, MAX_MESSAGE_LENGTH) }),
    ...(images.length > 0 && { files: images.map(({ name, mime_type, data }) => ({ name, mime_type, data })) }),
    conversation_id,
    turn_id,
    navigation_targets: helperNavigationTargets(),
    ...(page && { current_page: page, page_id: pageId, page_queries: 0 }),
    ...(focus && { focused_resource: focus }),
    ...(issues.length > 0 && { chat_issues: issues }),
    expires_at: new Date(Date.now() + TICKET_TTL_MS),
  };
  const attachments = images.map(({ name, mime_type, size }) => ({ name, mime_type, size }));
  let saveReply = resumeId ? await resumeHelperHistoryTurn(actor.subject, conversation_id, turn_id, resumeId) : undefined;
  let titleJob: Promise<void> | undefined;
  const admitTurn = resumeId ? undefined : async () => {
    saveReply = await beginHelperHistoryTurn(actor.subject, conversation_id, turn_id, screenText(message), attachments);
    titleJob = titleFirstHelperTurn(turn, async (message) => {
      if (!(await readPlatformHelperEnabled()) || !consume(email, "conversation-title").allowed) return;
      const title = await generateConversationTitle(message, { accessToken, model, userContextHeader });
      if (title && screenText(title) === title) return title;
    }).catch(() => console.warn("[platform helper] Could not update the conversation title"));
  };
  if (!resumeId) await assertActiveHelperConversation(actor.subject, conversation_id, true);
  if (resumeId) {
    const proposal = await readPlatformChange(resumeId, actor, { user, session, request }).catch((error: unknown) => {
      if (error instanceof ApiError && [403, 404].includes(error.statusCode)) return null;
      throw error;
    });
    if (proposal && !["applied", "cancelled", "expired", "uncertain"].includes(proposal.status)) {
      throw new ApiError("Apply or discard this proposal before resuming the chat.", 409);
    }
  }
  await (await getCollection<typeof turn>(TICKET_COLLECTION)).insertOne(turn);

  const response = await proxySSEStream(
    `${config.dynamicAgentsUrl}/api/v1/chat/platform-helper/stream`,
    JSON.stringify({ ticket }),
    { bearerToken: accessToken, platformMcpChat: true },
    "[platform helper]",
    { signal: request.signal, redirect: "error" },
  );
  if (!response.ok || !response.body) return response;
  if (!resumeId) {
    after(async () => { await titleJob; });
  }
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store, no-transform");
  return new Response(redactHelperStream(response.body, turn.conversation_id, screenText, async reply => {
    if (!saveReply) throw new ApiError("The Helper turn has not been saved.", 409);
    await saveReply(reply);
  }, Boolean(resumeId), admitTurn), {
    status: response.status,
    headers,
  });
});
