import { formatAgUiSseFrame } from "@/lib/agui-sse-format";
import type { HelperReply, HelperReplyPhase } from "@/lib/platform-helper-history.server";
import { isPlatformChangeId } from "@/lib/platform-mcp/change-id";
import { PLATFORM_CHANGE_REVIEW_TOOL } from "@/lib/platform-mcp/proposal-events";
import { platformSafeTextBoundary, platformSafeView, redactPlatformText } from "@/lib/platform-resource-state.server";
import { isPlatformHelperTargetId, type PlatformHelperTargetId } from "@/lib/product-tour-catalog";

const MAX_FRAME_LENGTH = 512 * 1024;
const MAX_TEXT_LENGTH = 32_000;

function redactToolContent(value: string): string {
  try {
    return JSON.stringify(platformSafeView(JSON.parse(value)));
  } catch {
    return redactPlatformText(value);
  }
}

function readPendingReview(event: Record<string, unknown>, changeIds: Set<string>): HelperReply["pendingReview"] {
  if (event.outcome !== "interrupt" || !event.interrupt || typeof event.interrupt !== "object") return;
  const { id, reason, payload } = event.interrupt as {
    id?: unknown; reason?: unknown; payload?: { tool_name?: unknown; tool_args?: { change_id?: unknown } };
  };
  const changeId = payload?.tool_args?.change_id;
  if (reason === "tool_approval" && payload?.tool_name === PLATFORM_CHANGE_REVIEW_TOOL &&
      typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id) &&
      isPlatformChangeId(changeId) && changeIds.has(changeId)) {
    return { changeId, interruptId: id };
  }
}

/**
 * Screen complete lines so ordinary Markdown streams without exposing a token
 * split across deltas. Credential labels and PEM boundaries can span lines.
 */
export function redactHelperStream(
  body: ReadableStream<Uint8Array>,
  conversationId: string,
  screenText: (value: string) => string,
  saveReply: (reply: HelperReply) => Promise<void>,
  resuming = false,
  admitTurn?: () => Promise<void>,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const messages = new Map<string, { content: string; length: number; truncated: boolean }>();
  const proposalCalls = new Set<string>();
  const privateReferenceCalls = new Set<string>();
  const showMeCalls = new Set<string>();
  const changeIds = new Set<string>();
  const toolCalls = new Map<string, number>();
  const tools: NonNullable<HelperReplyPhase["tools"]> = [];
  let showTarget: PlatformHelperTargetId | undefined;
  let proposalError: string | undefined;
  let assistantText = "";
  let buffer = "";
  let finished = false;

  async function transform(controller: TransformStreamDefaultController<Uint8Array>) {
    const emit = (type: string, data: Record<string, unknown>) => {
      if (type === "TEXT_MESSAGE_CONTENT" && typeof data.delta === "string") {
        assistantText = (assistantText + data.delta).slice(0, MAX_TEXT_LENGTH);
      }
      controller.enqueue(encoder.encode(formatAgUiSseFrame(type, data)));
    };
    for (let boundary = buffer.indexOf("\n\n"); boundary !== -1; boundary = buffer.indexOf("\n\n")) {
      if (boundary > MAX_FRAME_LENGTH) throw new Error("Helper event exceeds the stream limit.");
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const data = frame.split("\n").filter(line => line.startsWith("data: ")).map(line => line.slice(6)).join("\n");
      if (!data) continue;
      const event = JSON.parse(data) as Record<string, unknown>;
      // A terminal decision can outlive the runtime checkpoint. Close only
      // this saved pause, without replaying the write or inferring its result.
      if (resuming && !finished && event.type === "RUN_ERROR" && event.code === "platform_review_already_resumed") {
        const messageId = `${conversationId}-review-ended`;
        emit("TEXT_MESSAGE_START", { messageId, role: "assistant" });
        emit("TEXT_MESSAGE_CONTENT", { messageId, delta: "This turn is no longer paused. Check the review for its outcome and send a new message to continue." });
        emit("TEXT_MESSAGE_END", { messageId });
        event.type = "RUN_FINISHED";
        delete event.message;
        delete event.code;
      }
      const type = event.type;
      if (typeof type !== "string" || !/^[A-Z_]+$/.test(type)) continue;
      if (type === "RUN_STARTED" && admitTurn) {
        try {
          await admitTurn();
        } catch {
          finished = true;
          emit("RUN_ERROR", { message: "The helper could not save this turn. Check your chat history before trying again." });
          return;
        }
        admitTurn = undefined;
      }
      if (finished) return;
      const callId = event.toolCallId ?? event.tool_call_id;
      if (type === "TOOL_CALL_START" && typeof callId === "string" && event.toolCallName === "show_me") {
        if (showMeCalls.size < 20) showMeCalls.add(callId);
        continue;
      }
      if (type.startsWith("TOOL_CALL_") && typeof callId === "string" && showMeCalls.has(callId)) {
        if (type === "TOOL_CALL_RESULT" && !showTarget && typeof event.content === "string") {
          try {
            const id: unknown = JSON.parse(event.content)?.target_id;
            if (isPlatformHelperTargetId(id)) {
              showTarget = id;
              emit("TOOL_CALL_START", { toolCallId: callId, toolCallName: "show_me" });
              emit("TOOL_CALL_RESULT", { tool_call_id: callId, content: JSON.stringify({ target_id: id }) });
              emit("TOOL_CALL_END", { toolCallId: callId });
            }
          } catch {
            // Only a registered target from the structured tool result can become a button.
          }
        }
        continue;
      }
      if (type === "TOOL_CALL_START" && typeof callId === "string" &&
          event.toolCallName === "describe_current_page") {
        privateReferenceCalls.add(callId);
      }
      if (type.startsWith("TOOL_CALL_") && typeof callId === "string" && privateReferenceCalls.has(callId)) continue;
      if (type === "TOOL_CALL_START" && typeof callId === "string" && !toolCalls.has(callId) &&
          typeof event.toolCallName === "string" && /^[a-zA-Z0-9_.-]{1,100}$/.test(event.toolCallName) &&
          screenText(event.toolCallName) === event.toolCallName && tools.length < 80 &&
          event.toolCallName !== "propose_platform_change") {
        const call = tools.length;
        toolCalls.set(callId, call);
        tools.push({ call, offset: assistantText.length, name: event.toolCallName });
      }
      if (type === "TOOL_CALL_END" && typeof callId === "string") {
        const call = toolCalls.get(callId);
        if (call !== undefined) {
          toolCalls.delete(callId);
          tools.push({ call, offset: assistantText.length });
        }
      }
      if (type === "TEXT_MESSAGE_CONTENT" && typeof event.messageId === "string" && typeof event.delta === "string") {
        // The proposal outcome comes from the tool, so the reply cannot promise a missing diff.
        if (proposalCalls.size && !changeIds.size) continue;
        const message = messages.get(event.messageId) ?? { content: "", length: 0, truncated: false };
        if (!message.truncated) {
          message.length += event.delta.length;
          if (message.length > MAX_TEXT_LENGTH) {
            message.content = "";
            message.truncated = true;
          } else {
            message.content += event.delta;
            const end = platformSafeTextBoundary(message.content);
            if (end) {
              emit(type, { messageId: event.messageId, delta: screenText(message.content.slice(0, end)) });
              message.content = message.content.slice(end);
            }
          }
        }
        messages.set(event.messageId, message);
        continue;
      }
      if (type === "TEXT_MESSAGE_END" && typeof event.messageId === "string") {
        const message = messages.get(event.messageId);
        if (message?.content || message?.truncated) {
          emit("TEXT_MESSAGE_CONTENT", { messageId: event.messageId,
            delta: message.truncated ? "…[truncated]" : screenText(message.content) });
        }
        messages.delete(event.messageId);
      }
      if (type === "TOOL_CALL_ARGS" && typeof event.delta === "string") event.delta = redactToolContent(event.delta);
      if (type === "TOOL_CALL_START" && event.toolCallName === "propose_platform_change" &&
          typeof callId === "string" && proposalCalls.size < 100) proposalCalls.add(callId);
      if (type === "TOOL_CALL_RESULT" && typeof event.content === "string") {
        const safeContent = redactToolContent(event.content);
        event.content = safeContent;
        if (typeof callId === "string" && proposalCalls.has(callId)) {
          event.content = "";
          try {
            const result = JSON.parse(safeContent);
            if (result?.status === "pending" && isPlatformChangeId(result.change_id) && changeIds.size < 20) {
              changeIds.add(result.change_id);
              event.content = JSON.stringify({ change_id: result.change_id, status: "pending" });
            } else if (result?.skipped !== true && typeof result?.error === "string") {
              proposalError = screenText(result.error).slice(0, 500);
              event.content = JSON.stringify({ error: proposalError });
            }
          } catch {
            // Only a structured proposal result can open an inline review.
          }
        }
      }
      if (type === "RUN_STARTED" || type === "RUN_FINISHED") event.threadId = conversationId;
      if (type === "RUN_FINISHED" && !finished && proposalCalls.size && !changeIds.size) {
        const messageId = `${conversationId}-proposal-unavailable`;
        const detail = proposalError ? ` ${proposalError}` : "";
        const prefix = assistantText.trim() ? "\n\n" : "";
        emit("TEXT_MESSAGE_START", { messageId, role: "assistant" });
        emit("TEXT_MESSAGE_CONTENT", { messageId, delta: `${prefix}I couldn’t prepare a diff for review.${detail}` });
        emit("TEXT_MESSAGE_END", { messageId });
      }
      if (type === "RUN_FINISHED" && !finished && (resuming || assistantText.trim() || changeIds.size || showTarget)) {
        try {
          const pendingReview = readPendingReview(event, changeIds);
          const content = screenText(assistantText);
          await saveReply({ content, ...(changeIds.size && { changeIds: [...changeIds] }),
            ...(showTarget && { showTarget }), ...(pendingReview && { pendingReview }),
            ...((pendingReview || resuming) && tools.length && { tools: content === assistantText
              ? tools : tools.map(tool => ({ ...tool, offset: content.length })) }) });
        } catch {
          console.error("[platform helper] Could not save the assistant reply");
          finished = true;
          emit("RUN_ERROR", { message: "The helper could not save this reply to history." });
          continue;
        }
      }
      if (type === "RUN_FINISHED" || type === "RUN_ERROR") finished = true;
      emit(type, platformSafeView(event) as Record<string, unknown>);
    }
    if (buffer.length > MAX_FRAME_LENGTH) throw new Error("Incomplete helper stream event exceeds the stream limit.");
  }

  return body.pipeThrough(new TransformStream({
    async transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      await transform(controller);
    },
    async flush(controller) {
      buffer += decoder.decode();
      await transform(controller);
      if (!finished) controller.enqueue(encoder.encode(formatAgUiSseFrame("RUN_ERROR", {
        message: "The helper response ended early. Try sending your message again.",
      })));
    },
  }));
}
