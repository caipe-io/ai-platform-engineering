/**
 * AG-UI Browser Client
 *
 * Browser-side streaming client for the AG-UI protocol. Handles fetch,
 * AbortController, and raw event emission. Delegates protocol logic
 * (event parsing, state tracking, callback dispatch) to protocols/agui.ts.
 *
 * Routes (flat, conversation_id + protocol in body):
 *   POST /api/v1/chat/stream/start
 *   POST /api/v1/chat/stream/resume
 *   POST /api/v1/chat/stream/cancel
 */

import { isPlatformChangeId } from "@/lib/platform-mcp/change-id";
import { buildStreamErrorFromResponse } from "../stream-error";
import type { StreamAdapter } from "../adapter";
import type { RawStreamEvent,StreamCallbacks,StreamParams } from "../callbacks";
import { ASSISTANT_MESSAGE_ID_HEADER, ASSISTANT_TURN_ID_HEADER } from "@/lib/agentic-apps/request-headers";
import { type RawSSEEvent } from "../parse-sse";
import { recoverableStream } from "./recoverable-stream";
import {
createAGUIProtocolState,
processAGUIEvent,
resetProtocolState,
type AGUIProtocolState,
} from "../protocols/agui";

/** Flat API route prefix for chat streaming. */
const STREAM_BASE = "/api/v1/chat/stream";
const CANCEL_URL = `${STREAM_BASE}/cancel`;

// ═══════════════════════════════════════════════════════════════
// AGUIStreamAdapter
// ═══════════════════════════════════════════════════════════════

export class AGUIStreamAdapter implements StreamAdapter {
  private abortController: AbortController | null = null;
  private protocolState: AGUIProtocolState;
  private persistentRun = false;

  get canRecoverOnRefresh(): boolean {
    return this.persistentRun;
  }

  constructor(private readonly destination?: "platform-helper") {
    this.protocolState = createAGUIProtocolState();
  }

  abort(): void {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
  }

  async cancelStream(conversationId: string, agentId: string): Promise<boolean> {
    if (!this.persistentRun) this.abort();
    if (this.destination === "platform-helper") return true;

    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };

      const response = await fetch(CANCEL_URL, {
        method: "POST",
        credentials: "same-origin",
        headers,
        body: JSON.stringify({
          conversation_id: conversationId,
          agent_id: agentId,
        }),
      });

      if (!response.ok) {
        console.error(`[AGUIAdapter] Cancel failed: ${response.status}`);
        return false;
      }

      const result = await response.json();
      return result.cancelled === true || result.cancellation_requested === true;
    } catch (error) {
      console.error("[AGUIAdapter] Cancel error:", error);
      return false;
    }
  }

  async streamMessage(params: StreamParams, callbacks: StreamCallbacks): Promise<void> {
    if (this.destination === "platform-helper") {
      await this._stream("/api/platform/helper", JSON.stringify({
        conversation_id: params.conversationId,
        message: params.message,
        turn_id: params.turnId,
        page_id: params.clientContext?.page_id,
        focused_resource: params.clientContext?.focused_resource,
        chat_issues: params.clientContext?.chat_issues,
        ...(params.files?.length && { files: params.files }),
      }), callbacks);
      return;
    }

    const url = `${STREAM_BASE}/start`;
    const body = JSON.stringify({
      message: params.message,
      client_request_id: params.turnId ?? crypto.randomUUID(),
      conversation_id: params.conversationId,
      agent_id: params.agentId,
      ...(params.reasoningEffort && { reasoning_effort: params.reasoningEffort }),
      ...(params.turnId && { turn_id: params.turnId }),
      protocol: "agui",
      ...(params.forwardedProps && { forwarded_props: params.forwardedProps }),
      ...(params.clientContext && { client_context: params.clientContext }),
      ...(params.files?.length && { files: params.files }),
    });

    await this._stream(url, body, callbacks, params);
  }

  async resumeStream(params: StreamParams, callbacks: StreamCallbacks): Promise<void> {
    if (this.destination === "platform-helper") {
      const resume = JSON.parse(params.resumeData ?? "null");
      if (resume?.type !== "platform_change" || !isPlatformChangeId(resume.change_id) || !params.turnId) {
        throw new Error("The Helper can only resume a paused platform review.");
      }
      await this._stream("/api/platform/helper", JSON.stringify({
        conversation_id: params.conversationId,
        turn_id: params.turnId,
        resume_change_id: resume.change_id,
        page_id: params.clientContext?.page_id,
        focused_resource: params.clientContext?.focused_resource,
        chat_issues: params.clientContext?.chat_issues,
      }), callbacks);
      return;
    }
    const url = `${STREAM_BASE}/resume`;
    const body = JSON.stringify({
      conversation_id: params.conversationId,
      agent_id: params.agentId,
      ...(params.reasoningEffort && { reasoning_effort: params.reasoningEffort }),
      resume_data: params.resumeData,
      ...(params.turnId && { turn_id: params.turnId }),
      client_request_id: crypto.randomUUID(),
      protocol: "agui",
      ...(params.forwardedProps && { forwarded_props: params.forwardedProps }),
      ...(params.clientContext && { client_context: params.clientContext }),
    });

    await this._stream(url, body, callbacks, params);
  }

  async recoverRun(runId: string, callbacks: StreamCallbacks, conversationId?: string): Promise<void> {
    const scope = conversationId ? `&conversation_id=${encodeURIComponent(conversationId)}` : "";
    await this._stream(`/api/harness-engine/runs/${encodeURIComponent(runId)}/events/stream?after=0&protocol=agui${scope}`, undefined, callbacks);
  }

  // ── Private: shared stream loop ────────────────────────────

  private async _stream(
    url: string,
    body: string | undefined,
    callbacks: StreamCallbacks,
    reply?: Pick<StreamParams, "assistantMessageId" | "turnId">,
  ): Promise<void> {
    this.persistentRun = false;
    resetProtocolState(this.protocolState);

    if (this.abortController) {
      this.abortController.abort();
    }
    const controller = new AbortController();
    this.abortController = controller;

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "Accept": "text/event-stream",
    };

    if (reply?.assistantMessageId && reply.turnId) {
      headers[ASSISTANT_MESSAGE_ID_HEADER] = reply.assistantMessageId;
      headers[ASSISTANT_TURN_ID_HEADER] = reply.turnId;
    }

    try {
      const response = await fetch(url, {
        method: body === undefined ? "GET" : "POST",
        credentials: "same-origin",
        headers,
        body,
        signal: controller.signal,
      });

      if (!response.ok) {
        throw await buildStreamErrorFromResponse(response);
      }

      controller.signal.throwIfAborted();
      if (response.body && response.headers.get("content-type")?.includes("text/event-stream")) {
        callbacks.onAdmitted?.();
      }
      this.persistentRun = Boolean(response.headers.get("X-Harness-Run-ID"));
      const harnessId = response.headers.get("X-Harness-ID");
      if (this.persistentRun && harnessId) callbacks.onRuntime?.(harnessId);
      for await (const raw of recoverableStream(response, "agui", controller.signal)) {
        this._emitRawEvent(raw, callbacks);

        // Parse and dispatch via protocol state machine
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(raw.data);
        } catch {
          console.error(`[AGUIAdapter] Failed to parse event data:`, raw.data);
          continue;
        }

        const terminal = processAGUIEvent(raw.event, parsed, this.protocolState, callbacks);
        if (terminal) break;
      }
    } catch (error) {
      if ((error as Error).name === "AbortError") {
        return;
      }
      throw error;
    } finally {
      if (this.abortController === controller) this.abortController = null;
    }
  }

  /**
   * Emit a raw event for persistence / replay.
   */
  private _emitRawEvent(raw: RawSSEEvent, callbacks: StreamCallbacks): void {
    if (!callbacks.onRawEvent) return;

    let parsedData: unknown;
    try {
      parsedData = JSON.parse(raw.data);
    } catch {
      parsedData = raw.data;
    }

    const rawEvent: RawStreamEvent = {
      type: raw.event,
      data: parsedData,
      timestamp: Date.now(),
    };
    callbacks.onRawEvent(rawEvent);
  }
}
