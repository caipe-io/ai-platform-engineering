/**
 * StreamAdapter — protocol-agnostic interface for consuming SSE streams.
 *
 * Mirror of the backend StreamEncoder ABC. Components call adapter methods
 * and receive semantic callbacks — they never see wire events.
 *
 * The factory creates the appropriate adapter based on the protocol config.
 *
 * Routes (flat, conversation_id + protocol in body):
 *   POST /api/v1/chat/stream/start   → streamMessage
 *   POST /api/v1/chat/stream/resume   → resumeStream
 *   POST /api/v1/chat/stream/cancel   → cancelStream
 */

import type { StreamCallbacks,StreamParams } from "./callbacks";
import { AGUIStreamAdapter } from "./clients/browser-agui-consumer";
import { CustomStreamAdapter } from "./clients/browser-custom-consumer";

// ═══════════════════════════════════════════════════════════════
// Adapter interface
// ═══════════════════════════════════════════════════════════════

export interface StreamAdapter {
  /** True after the server confirms a run that can survive a page refresh. */
  readonly canRecoverOnRefresh?: boolean;

  /** Stream events for a new user message */
  streamMessage(params: StreamParams, callbacks: StreamCallbacks): Promise<void>;

  /** Resume streaming after HITL form submission */
  resumeStream(params: StreamParams, callbacks: StreamCallbacks): Promise<void>;

  /** Recover an existing Engine run without submitting another command. */
  recoverRun(runId: string, callbacks: StreamCallbacks, conversationId?: string): Promise<void>;

  /** Cancel the stream on the backend. Pass the run id when it is known so a
   * late cancel targets the run this turn was admitted as, not a newer one. */
  cancelStream(conversationId: string, agentId: string, runId?: string): Promise<boolean>;

  /**
   * Fence a Stop that arrived before the server acknowledged the run. The
   * adapter keeps the request and cancels the admitted producer as soon as the
   * server answers with a durable run id.
   *
   * Returns true when the fence is armed and the caller has to wait for
   * onDeferredStopResult. Returns false when the stream was never admitted and
   * the adapter closed it here, so there is nothing left to wait for.
   */
  requestCancelOnAdmission?(scope: { conversationId: string; agentId: string }): boolean;

  /** Abort the client-side HTTP connection */
  abort(): void;
}

// ═══════════════════════════════════════════════════════════════
// Factory
// ═══════════════════════════════════════════════════════════════

export interface StreamAdapterConfig {
  /** Wire protocol: "custom" for legacy SSE, "agui" for AG-UI */
  protocol: "custom" | "agui";
  destination?: "platform-helper";
}

/**
 * Create a protocol-specific stream adapter.
 *
 * First-party browser requests authenticate with the same-origin session cookie.
 * The adapter owns the HTTP lifecycle (fetch, abort, error handling).
 * Callers just provide StreamCallbacks.
 *
 * Routes are flat — conversation_id and protocol are in the request body:
 *   /api/v1/chat/stream/start
 *   /api/v1/chat/stream/resume
 *   /api/v1/chat/stream/cancel
 */
export function createStreamAdapter(config: StreamAdapterConfig): StreamAdapter {
  switch (config.protocol) {
    case "agui":
      return new AGUIStreamAdapter(config.destination);
    case "custom":
    default:
      return new CustomStreamAdapter();
  }
}
