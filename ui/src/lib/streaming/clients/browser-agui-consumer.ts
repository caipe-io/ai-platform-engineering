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

import { buildStreamErrorFromResponse } from "../stream-error";
import type { StreamAdapter } from "../adapter";
import type { RawStreamEvent,StreamCallbacks,StreamParams } from "../callbacks";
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
  private cancelOnAdmission = false;
  private cancelScope: { conversationId: string; agentId: string } | null = null;

  get canRecoverOnRefresh(): boolean {
    return this.persistentRun;
  }

  constructor() {
    this.protocolState = createAGUIProtocolState();
  }

  abort(): void {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
  }

  requestCancelOnAdmission(scope: { conversationId: string; agentId: string }): void {
    this.cancelOnAdmission = true;
    this.cancelScope = scope;
  }

  async cancelStream(conversationId: string, agentId: string): Promise<boolean> {
    // A Stop pressed before the server admitted the run must not close the
    // request that is still waiting for the run id: the fence in _stream
    // cancels the producer as soon as the server admits it, and closing the
    // fetch here would reject it before the run id ever arrives.
    if (!this.persistentRun && !this.cancelOnAdmission) this.abort();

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

    await this._stream(url, body, callbacks);
  }

  async resumeStream(params: StreamParams, callbacks: StreamCallbacks): Promise<void> {
    const url = `${STREAM_BASE}/resume`;
    const body = JSON.stringify({
      conversation_id: params.conversationId,
      agent_id: params.agentId,
      ...(params.reasoningEffort && { reasoning_effort: params.reasoningEffort }),
      resume_data: params.resumeData,
      client_request_id: crypto.randomUUID(),
      protocol: "agui",
      ...(params.forwardedProps && { forwarded_props: params.forwardedProps }),
      ...(params.clientContext && { client_context: params.clientContext }),
    });

    await this._stream(url, body, callbacks);
  }

  async recoverRun(runId: string, callbacks: StreamCallbacks, conversationId?: string): Promise<void> {
    const scope = conversationId ? `&conversation_id=${encodeURIComponent(conversationId)}` : "";
    await this._stream(`/api/harness-engine/runs/${encodeURIComponent(runId)}/events/stream?after=0&protocol=agui${scope}`, undefined, callbacks);
  }

  // ── Private: shared stream loop ────────────────────────────

  private async _stream(url: string, body: string | undefined, callbacks: StreamCallbacks): Promise<void> {
    this.persistentRun = false;
    resetProtocolState(this.protocolState);

    if (this.abortController) {
      this.abortController.abort();
    }
    this.abortController = new AbortController();

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "Accept": "text/event-stream",
    };

    try {
      const response = await fetch(url, {
        method: body === undefined ? "GET" : "POST",
        credentials: "same-origin",
        headers,
        body,
        signal: this.abortController.signal,
      });

      if (!response.ok) {
        throw await buildStreamErrorFromResponse(response);
      }

      this.persistentRun = Boolean(response.headers.get("X-Harness-Run-ID"));
      if (this.cancelOnAdmission) {
        // Stop was pressed while this request was still being admitted, so the
        // earlier cancel found no run to cancel. If the server has admitted a
        // run now, cancel it; either way the turn is dead, so stop following it.
        const scope = this.cancelScope;
        this.cancelOnAdmission = false;
        this.cancelScope = null;
        if (this.persistentRun && scope) await this.cancelStream(scope.conversationId, scope.agentId);
        this.abort();
        return;
      }
      const harnessId = response.headers.get("X-Harness-ID");
      if (this.persistentRun && harnessId) callbacks.onRuntime?.(harnessId);
      for await (const raw of recoverableStream(response, "agui", this.abortController.signal)) {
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
      this.abortController = null;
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
