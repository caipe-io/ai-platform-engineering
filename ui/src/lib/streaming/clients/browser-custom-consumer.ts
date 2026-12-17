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
import { EXECUTION_UNCONFIRMED_CODE } from "../callbacks";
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
/** How long a cancel request may take before the Stop is reported unconfirmed. */
const CANCEL_REQUEST_TIMEOUT_MS = 10_000;

export class CustomStreamAdapter implements StreamAdapter {
  private abortController: AbortController | null = null;
  private persistentRun = false;
  private cancelOnAdmission = false;
  private cancelScope: { conversationId: string; agentId: string } | null = null;
  private admissionFenceTimer: ReturnType<typeof setTimeout> | null = null;
  private admissionResolved = false;
  private runId: string | null = null;
  /** Run whose Stop the server accepted but whose producer has not released it. */
  private deferredStopRunId: string | null = null;
  /** Callbacks of the turn a Stop is fencing, so a timeout can report it. */
  private deferredStopCallbacks: StreamCallbacks | null = null;
  /**
   * Whether the last run this client followed was seen to end and release its
   * session. A run that ends releases it; a run that fails without a confirmed
   * execution keeps it reserved, and a stream that just drops releases nothing
   * we can see, so the Stop stays unconfirmed in both of those.
   */
  private lastRunReleased = false;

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

  requestCancelOnAdmission(scope: { conversationId: string; agentId: string }): boolean {
    // A stream whose headers already arrived without a run id has nothing to
    // fence and no run id coming, so close it now instead of leaving it open.
    if (this.admissionResolved && !this.persistentRun) {
      this.abort();
      return false;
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
      // The server never admitted the run, so nothing was cancelled and the
      // Stop is unconfirmed. Report that instead of ending the turn as a
      // dropped connection with no outcome.
      this.deferredStopCallbacks?.onDeferredStopResult?.(false, null);
      this.abort();
    }, ADMISSION_FENCE_TIMEOUT_MS);
    return true;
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

    // A cancel request that never answers would leave the turn unfinishable:
    // the stream loop never starts and the store refuses another Stop while
    // the turn is stopping. Bound the request and report it unconfirmed.
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), CANCEL_REQUEST_TIMEOUT_MS);

    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };

      const response = await fetch(CANCEL_URL, {
        method: "POST",
        credentials: "same-origin",
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          conversation_id: conversationId,
          agent_id: agentId,
          ...((runId ?? this.runId) ? { run_id: runId ?? this.runId } : {}),
        }),
      });

      if (!response.ok) {
        console.error(`[CustomAdapter] Cancel failed: ${response.status}`);
        return false;
      }

      const result = await response.json();
      // An accepted request still needs a live subscriber to observe release.
      return result.cancelled === true || (this.abortController !== null && result.cancellation_requested === true);
    } catch (error) {
      console.error("[CustomAdapter] Cancel error:", error);
      return false;
    } finally {
      clearTimeout(deadline);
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
    this.deferredStopRunId = null;
    this.deferredStopCallbacks = callbacks;
    this.lastRunReleased = false;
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
        // earlier cancel found no run to cancel.
        const scope = this.cancelScope;
        const fenceRunId = this.runId;
        this.cancelOnAdmission = false;
        this.cancelScope = null;
        this.clearAdmissionFence();
        if (!this.persistentRun || !scope || !fenceRunId) {
          // Nothing was admitted, so no producer is running and the turn is
          // dead as soon as this request closes.
          // A legacy stream has no named run. Never send a speculative
          // cancel-active while an Engine admission is pending.
          if (scope && response.ok && response.headers.get("content-type")?.includes("text/event-stream")) void this.cancelStream(scope.conversationId, scope.agentId);
          callbacks.onDeferredStopResult?.(true, null);
          this.abort();
          return;
        }
        // Target the run this turn was admitted as, so a late fence cannot
        // cancel a newer turn that has since become the conversation's run.
        const accepted = await this.cancelStream(scope.conversationId, scope.agentId, fenceRunId);
        if (!accepted) {
          // The server did not accept the Stop. Report that and keep following
          // the admitted run so the turn stays visible and Stop stays usable.
          callbacks.onDeferredStopResult?.(false, fenceRunId);
          if (!response.ok) {
            // The start request admitted the run and then failed, so its body
            // cannot be followed. Recover the run instead of dropping it.
            await this.recoverRun(fenceRunId, callbacks, scope.conversationId);
            return;
          }
        } else {
          // The Stop was accepted, but the producer may still be draining its
          // session. Keep the stream open and report the release only when the
          // run ends, so a new turn cannot start on top of it.
          this.deferredStopRunId = fenceRunId;
          if (!response.ok) {
            // The start response admitted the run and then failed, so its body
            // cannot be followed. Watch the run through recovery instead of
            // dropping a run that is still releasing its session. If recovery
            // fails the release is unknown, so report it unconfirmed rather than
            // throwing the Stop away.
            this.deferredStopRunId = null;
            let released = false;
            try {
              await this.recoverRun(fenceRunId, callbacks, scope.conversationId);
              // The recovered stream reports what it saw: a run it could not
              // confirm keeps its session reserved, so the Stop stays unknown.
              released = this.lastRunReleased;
            } catch (error) {
              console.error(`[CustomAdapter] Run recovery failed after an accepted Stop:`, error);
            }
            callbacks.onDeferredStopResult?.(released, fenceRunId);
            return;
          }
        }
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
      this.reportDeferredStopRelease(callbacks);
    } catch (error) {
      this.admissionResolved = true;
      this.reportDeferredStopRelease(callbacks);
      if ((error as Error).name === "AbortError") {
        // Client-side abort — not an error
        return;
      }
      throw error;
    } finally {
      this.abortController = null;
    }
  }

  /**
   * Report the outcome of a run whose Stop the server accepted, once its stream
   * ends. The turn stays in its stopping state until this fires. A run we could
   * not see release its session reports unconfirmed, with the run id, so the turn
   * keeps its Stop and its warning instead of claiming a cancellation that may
   * not have happened.
   */
  private reportDeferredStopRelease(callbacks: StreamCallbacks): void {
    const runId = this.deferredStopRunId;
    if (!runId) return;
    this.deferredStopRunId = null;
    callbacks.onDeferredStopResult?.(this.lastRunReleased, runId);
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
          // The run reached its terminal event, so the session it held is gone.
          this.lastRunReleased = true;
          if (parsed.outcome === "cancelled") {
            if (callbacks.onCancelled) callbacks.onCancelled();
            else callbacks.onError?.("The run was stopped before completion.");
          } else callbacks.onDone?.();
          return true;
        }

        case "error": {
          const parsed = JSON.parse(data);
          // A run that fails without a confirmed execution keeps its session
          // reserved, so a Stop reported against it is unconfirmed; any other
          // failure ends the run and releases the session.
          this.lastRunReleased = parsed.code !== EXECUTION_UNCONFIRMED_CODE;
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
