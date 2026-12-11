/**
 * Custom SSE protocol adapter.
 *
 * Consumes the legacy custom SSE format (event types: content, tool_start,
 * tool_end, input_required, context_usage, warning, error, done) and
 * translates them into protocol-agnostic StreamCallbacks.
 *
 * Routes (flat, conversation_id + protocol in body):
 *   POST /api/v1/chat/stream/start
 *   POST /api/v1/chat/stream/resume
 *   POST /api/v1/chat/stream/cancel
 */

import { parseContextUsageData,type InputFieldDefinition } from "@/lib/streaming/types";
import type { StreamAdapter } from "../adapter";
import type { RawStreamEvent,StreamCallbacks,StreamParams } from "../callbacks";
import { type RawSSEEvent } from "../parse-sse";
import { recoverableStream } from "./recoverable-stream";
import { buildStreamErrorFromResponse } from "../stream-error";

/** Flat API route prefix for chat streaming. */
const STREAM_BASE = "/api/v1/chat/stream";
const CANCEL_URL = `${STREAM_BASE}/cancel`;

// ═══════════════════════════════════════════════════════════════
// CustomStreamAdapter
// ═══════════════════════════════════════════════════════════════

/** How long a Stop waits for the server to admit a run before the client gives up. */
const ADMISSION_FENCE_TIMEOUT_MS = 30_000;

export class CustomStreamAdapter implements StreamAdapter {
  private abortController: AbortController | null = null;
  private persistentRun = false;
  private cancelOnAdmission = false;
  private cancelScope: { conversationId: string; agentId: string } | null = null;
  private admissionFenceTimer: ReturnType<typeof setTimeout> | null = null;
  private admissionResolved = false;
  private runId: string | null = null;

  get canRecoverOnRefresh(): boolean {
    return this.persistentRun;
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
        console.error(`[CustomAdapter] Cancel failed: ${response.status}`);
        return false;
      }

      const result = await response.json();
      return result.cancelled === true || result.cancellation_requested === true;
    } catch (error) {
      console.error("[CustomAdapter] Cancel error:", error);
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
      protocol: "custom",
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
      protocol: "custom",
      ...(params.forwardedProps && { forwarded_props: params.forwardedProps }),
      ...(params.clientContext && { client_context: params.clientContext }),
    });

    await this._stream(url, body, callbacks);
  }

  // ── Private: shared stream loop ────────────────────────────

  async recoverRun(runId: string, callbacks: StreamCallbacks, conversationId?: string): Promise<void> {
    const scope = conversationId ? `&conversation_id=${encodeURIComponent(conversationId)}` : "";
    await this._stream(`/api/harness-engine/runs/${encodeURIComponent(runId)}/events/stream?after=0&protocol=custom${scope}`, undefined, callbacks);
  }

  private async _stream(url: string, body: string | undefined, callbacks: StreamCallbacks): Promise<void> {
    this.persistentRun = false;
    this.admissionResolved = false;
    this.runId = null;
    // A fence armed before this stream started belongs to this turn: Stop was
    // pressed while the request was still being set up, so keep it.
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
        // Build a structured StreamError so the chat panel can distinguish
        // auth failures (toast + sign-in CTA) from generic backend errors
        // (inline error in the assistant turn). See lib/streaming/stream-error.ts.
        throw await buildStreamErrorFromResponse(response);
      }
      const harnessId = response.headers.get("X-Harness-ID");
      if (this.persistentRun && harnessId) callbacks.onRuntime?.(harnessId);
      for await (const raw of recoverableStream(response, "custom", this.abortController.signal)) {
        this._emitRawEvent(raw, callbacks);
        const terminal = this._dispatchEvent(raw, callbacks);
        if (terminal) break;
      }
    } catch (error) {
      this.admissionResolved = true;
      if ((error as Error).name === "AbortError") {
        // Client-side abort — not an error
        return;
      }
      throw error;
    } finally {
      this.abortController = null;
    }
  }

  // ── Private: event dispatch ────────────────────────────────

  /**
   * Dispatch a single raw SSE event to the appropriate callback.
   * Returns true if this is a terminal event (stream should stop).
   */
  private _dispatchEvent(raw: RawSSEEvent, callbacks: StreamCallbacks): boolean {
    const { event, data } = raw;

    try {
      switch (event) {
        case "content": {
          const parsed = JSON.parse(data);
          callbacks.onContent?.(parsed.text ?? "", parsed.namespace ?? []);
          return false;
        }

        case "tool_start": {
          const parsed = JSON.parse(data);
          callbacks.onToolStart?.(
            parsed.tool_call_id,
            parsed.tool_name,
            parsed.args,
            parsed.namespace ?? [],
          );
          return false;
        }

        case "tool_output": {
          const parsed = JSON.parse(data);
          callbacks.onToolOutput?.(parsed.tool_call_id, parsed.result, parsed.namespace ?? []);
          return false;
        }

        case "tool_end": {
          const parsed = JSON.parse(data);
          callbacks.onToolEnd?.(
            parsed.tool_call_id,
            undefined, // custom protocol doesn't include tool_name in tool_end
            parsed.error,
            parsed.namespace ?? [],
            undefined, // args (not sent in custom protocol tool_end)
            parsed.result,
          );
          return false;
        }

        case "input_required": {
          const parsed = JSON.parse(data);
          if (parsed.type === "tool_approval") {
            callbacks.onToolApprovalRequired?.(
              parsed.interrupt_id,
              parsed.tool_name,
              parsed.tool_args,
              parsed.allowed_decisions,
              parsed.agent,
              parsed.tool_approvals,
            );
          } else {
            callbacks.onInputRequired?.(
              parsed.interrupt_id,
              parsed.prompt,
              parsed.fields as InputFieldDefinition[],
              parsed.agent,
            );
          }
          return true; // terminal — stream pauses for user input
        }

        case "warning": {
          const parsed = JSON.parse(data);
          callbacks.onWarning?.(parsed.message, parsed.namespace ?? []);
          return false;
        }

        case "context_usage": {
          const parsed = JSON.parse(data) as Record<string, unknown>;
          const usage = parseContextUsageData(parsed);
          if (usage) {
            callbacks.onContextUsage?.(
              usage,
              (parsed.namespace as string[]) ?? [],
            );
          }
          return false;
        }

        case "done": {
          const parsed = JSON.parse(data);
          if (parsed.outcome === "cancelled") {
            if (callbacks.onCancelled) callbacks.onCancelled();
            else callbacks.onError?.("The run was stopped before completion.");
          } else callbacks.onDone?.();
          return true;
        }

        case "error": {
          const parsed = JSON.parse(data);
          callbacks.onError?.(parsed.error || "Unknown error");
          return true;
        }

        default:
          // Unknown event type — skip
          return false;
      }
    } catch (e) {
      console.error(`[CustomAdapter] Failed to parse ${event} data:`, e, data);
      return false;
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
