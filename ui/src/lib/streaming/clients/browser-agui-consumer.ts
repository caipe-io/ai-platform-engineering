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

/** How long a Stop waits for the server to admit a run before the client gives up. */
const ADMISSION_FENCE_TIMEOUT_MS = 30_000;

export class AGUIStreamAdapter implements StreamAdapter {
  private abortController: AbortController | null = null;
  private protocolState: AGUIProtocolState;
  private persistentRun = false;
  private cancelOnAdmission = false;
  private cancelScope: { conversationId: string; agentId: string } | null = null;
  private admissionFenceTimer: ReturnType<typeof setTimeout> | null = null;
  private admissionResolved = false;
  private runId: string | null = null;

  get canRecoverOnRefresh(): boolean {
    return this.persistentRun;
  }

  constructor() {
    this.protocolState = createAGUIProtocolState();
  }

  abort(): void {
    this.clearAdmissionFence();
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
  }

  requestCancelOnAdmission(scope: { conversationId: string; agentId: string }): void {
    // A stream whose headers already arrived without a run id has nothing to
    // fence and no run id coming, so close it now instead of leaving it open.
    if (this.admissionResolved && !this.persistentRun) {
      this.abort();
      return;
    }
    this.cancelOnAdmission = true;
    this.cancelScope = scope;
    this.clearAdmissionFence();
    // A server that never answers the start request would otherwise hold the
    // connection open for good. Bound the wait, then close the stream.
    this.admissionFenceTimer = setTimeout(() => {
      this.admissionFenceTimer = null;
      this.cancelOnAdmission = false;
      this.cancelScope = null;
      this.abort();
    }, ADMISSION_FENCE_TIMEOUT_MS);
  }

  private clearAdmissionFence(): void {
    if (this.admissionFenceTimer) {
      clearTimeout(this.admissionFenceTimer);
      this.admissionFenceTimer = null;
    }
  }

  async cancelStream(conversationId: string, agentId: string, runId?: string): Promise<boolean> {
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
          ...(runId ? { run_id: runId } : {}),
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
    this.admissionResolved = false;
    this.runId = null;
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

      // The server can admit a run and still answer with an error status (a 503
      // when the event subscription fails, for example), so read admission
      // before deciding the response is a failure.
      this.admissionResolved = true;
      const admittedRunId = response.headers.get("X-Harness-Run-ID");
      this.persistentRun = Boolean(admittedRunId);
      this.runId = admittedRunId;
      if (this.cancelOnAdmission) {
        // Stop was pressed while this request was still being admitted, so the
        // earlier cancel found no run to cancel. If the server has admitted a
        // run now, cancel it and tell the caller whether the server accepted it.
        const scope = this.cancelScope;
        const fenceRunId = this.runId;
        this.cancelOnAdmission = false;
        this.cancelScope = null;
        this.clearAdmissionFence();
        // A stream that was never admitted has no producer to cancel, so the
        // turn is already dead once this request ends.
        const confirmed = !this.persistentRun || !scope
          ? true
          // Target the run this turn was admitted as, so a late fence cannot
          // cancel a newer turn that has since become the conversation's run.
          : await this.cancelStream(scope.conversationId, scope.agentId, fenceRunId ?? undefined);
        callbacks.onDeferredStopResult?.(confirmed, fenceRunId);
        if (confirmed) {
          this.abort();
          return;
        }
        // A rejected Stop leaves the run live. Keep following it so the turn
        // stays visible and Stop can be retried against the admitted run.
      }

      if (!response.ok) {
        throw await buildStreamErrorFromResponse(response);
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
      this.admissionResolved = true;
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
