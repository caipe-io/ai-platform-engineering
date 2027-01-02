import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { ApiError } from "@/lib/api-error";
import { getCollection } from "@/lib/mongodb";
import { withConversationSharingLock } from "@/lib/rbac/conversation-sharing-mutation";
import { parseSSEFrame } from "@/lib/streaming/parse-sse";
import { AGUI } from "@/lib/streaming/protocols/agui";
import type { Conversation } from "@/types/mongodb";

interface ReplyScope {
  conversationId: string;
  appId: string;
  agentId: string;
  turnId: string;
  messageId: string;
}

interface AssistantCompletion {
  _id: string;
  conversation_id: string;
  app_id: string;
  agent_id: string;
  turn_id: string;
  message_id: string;
  content_hash: string;
}

const COLLECTION = "app_assistant_completions";
const MAX_FRAME_LENGTH = 1024 * 1024;
const MAX_OPEN_MESSAGES = 32;
const LOCK_RETRY_DELAYS_MS = [25, 75];
const FRAME_BOUNDARY = /(?:\r?\n)(?:\r?\n)/;

function completion(scope: ReplyScope, contentHash: string): AssistantCompletion {
  return {
    _id: JSON.stringify([scope.conversationId, scope.messageId]),
    conversation_id: scope.conversationId,
    app_id: scope.appId,
    agent_id: scope.agentId,
    turn_id: scope.turnId,
    message_id: scope.messageId,
    content_hash: contentHash,
  };
}

export async function hasAppAssistantCompletion(scope: ReplyScope, content: string): Promise<boolean> {
  const completions = await getCollection<AssistantCompletion>(COLLECTION);
  const digest = createHash("sha256").update(content, "utf16le").digest("hex");
  return Boolean(await completions.findOne(completion(scope, digest), { projection: { _id: 1 } }));
}

export async function deleteAppAssistantCompletions(conversationId: string, messageIds?: string[]): Promise<void> {
  const completions = await getCollection<AssistantCompletion>(COLLECTION);
  await completions.deleteMany({
    conversation_id: conversationId,
    ...(messageIds && { message_id: { $in: messageIds } }),
  });
}

async function recordAppAssistantCompletion(scope: ReplyScope, contentHash: string): Promise<void> {
  const { _id, ...confirmed } = completion(scope, contentHash);
  for (let attempt = 0; ; attempt++) {
    try {
      // Permanent deletion holds this lock until both the confirmations and the conversation are gone.
      await withConversationSharingLock(scope.conversationId, async (guard) => {
        const conversations = await getCollection<Conversation>("conversations");
        const conversation = await conversations.findOne(
          { _id: scope.conversationId, client_type: "webui", deleted_at: null },
          { projection: { _id: 1 } },
        );
        if (!conversation) return;

        const completions = await getCollection<AssistantCompletion>(COLLECTION);
        // A retry cannot replace a confirmed reply, even if a runtime reuses a turn ID.
        await guard.runExclusive(() => completions.updateOne(
          { _id },
          { $setOnInsert: confirmed },
          { upsert: true },
        ));
      });
      return;
    } catch (error) {
      const retryDelay = LOCK_RETRY_DELAYS_MS[attempt];
      if (!(error instanceof ApiError) || error.statusCode !== 409 || retryDelay === undefined) throw error;
      await delay(retryDelay);
    }
  }
}

function isSuccessfulOutcome(outcome: unknown): boolean {
  return outcome === undefined || outcome === "success" ||
    (outcome !== null && typeof outcome === "object" && !Array.isArray(outcome) &&
      "type" in outcome && outcome.type === "success");
}

/** Observe trusted app frames without changing the stream delivered to the browser. */
export function attestAppAssistantCompletion(
  stream: ReadableStream<Uint8Array>,
  scope: ReplyScope,
  { requireRuntimeTurn }: { requireRuntimeTurn: boolean },
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  // Hash code units so a surrogate pair split across text deltas hashes like the saved reply.
  const hash = createHash("sha256");
  const openMessages = new Set<string>();
  let runId: string | undefined;
  let hasText = false;
  let observing = true;
  let pending = "";

  // Only resumed starts require an ID. Any supplied lifecycle ID must agree.
  function matchesTurn(turnId: unknown, required = false): boolean {
    return turnId === undefined ? !required : turnId === scope.turnId;
  }

  async function observe(frame: string) {
    const raw = parseSSEFrame(frame);
    if (!raw) return;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(raw.data);
    } catch {
      observing = false;
      return;
    }
    if (!event || typeof event !== "object" || Array.isArray(event)) {
      observing = false;
      return;
    }

    const messageId = event.messageId;
    switch (raw.event) {
      case AGUI.RUN_STARTED:
        if (runId || typeof event.runId !== "string" || !event.runId ||
            event.threadId !== scope.conversationId || !matchesTurn(event.turnId, requireRuntimeTurn)) {
          observing = false;
          break;
        }
        runId = event.runId;
        break;

      case AGUI.TEXT_MESSAGE_START:
        if (!runId || typeof messageId !== "string" || !messageId ||
            openMessages.size >= MAX_OPEN_MESSAGES || openMessages.has(messageId) ||
            (event.role !== undefined && event.role !== "assistant")) {
          observing = false;
          break;
        }
        openMessages.add(messageId);
        break;

      case AGUI.TEXT_MESSAGE_CONTENT:
        if (typeof messageId !== "string" || !openMessages.has(messageId) || typeof event.delta !== "string") {
          observing = false;
          break;
        }
        hasText ||= event.delta.trim().length > 0;
        hash.update(event.delta, "utf16le");
        break;

      case AGUI.TEXT_MESSAGE_END:
        if (typeof messageId !== "string" || !openMessages.delete(messageId)) observing = false;
        break;

      case AGUI.RUN_ERROR:
        observing = false;
        break;

      case AGUI.CUSTOM:
        if (event.name === "INPUT_REQUIRED") observing = false;
        break;

      case AGUI.RUN_FINISHED: {
        observing = false;
        if (!runId || event.runId !== runId || event.threadId !== scope.conversationId ||
            !matchesTurn(event.turnId) ||
            openMessages.size || !hasText || !isSuccessfulOutcome(event.outcome)) return;
        try {
          await recordAppAssistantCompletion(scope, hash.digest("hex"));
        } catch {
          // Keep the reply readable. Without the persisted confirmation, actions fail closed.
          console.error("[assistant-completion] Could not record the completed app assistant reply");
        }
        break;
      }
    }
  }

  return stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      if (observing) {
        pending += decoder.decode(chunk, { stream: true });
        let boundary = FRAME_BOUNDARY.exec(pending);
        while (observing && boundary && boundary.index <= MAX_FRAME_LENGTH) {
          await observe(pending.slice(0, boundary.index));
          pending = pending.slice(boundary.index + boundary[0].length);
          boundary = FRAME_BOUNDARY.exec(pending);
        }
        if (!observing || pending.length > MAX_FRAME_LENGTH + 3) {
          observing = false;
          pending = "";
        }
      }

      // Wait for the confirmation write before releasing the terminal frame.
      controller.enqueue(chunk);
    },
  }));
}
