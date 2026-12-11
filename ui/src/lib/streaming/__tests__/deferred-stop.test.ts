/** @jest-environment node */
jest.mock("../../native-extensions/manifests.generated", () => ({ installedNativeExtensionManifests: [] }), { virtual: true });

import { AGUIStreamAdapter } from "../clients/browser-agui-consumer";
import { CustomStreamAdapter } from "../clients/browser-custom-consumer";
import type { StreamAdapter } from "../adapter";
import type { StreamCallbacks } from "../callbacks";

const SCOPE = { conversationId: "conversation-example", agentId: "agent-example" };

interface Harness {
  adapter: StreamAdapter;
  stream: Promise<void>;
  aborted: () => boolean;
  /** Releases the start request, which then admits the run. */
  admit: () => void;
  cancelBodies: Array<Record<string, unknown>>;
}

/**
 * Start a stream that stays unacknowledged until `admit()` is called, with a
 * cancel endpoint that answers `cancelled`.
 */
function startFencedStream(
  Adapter: new () => StreamAdapter,
  cancelled: boolean,
  callbacks: StreamCallbacks,
): Harness {
  const adapter = new Adapter();
  const cancelBodies: Array<Record<string, unknown>> = [];
  let aborted = false;
  let rejectBody: (() => void) | null = null;
  let admit: () => void = () => {};
  const admitted = new Promise<void>((resolve) => { admit = resolve; });
  const originalFetch = global.fetch;
  global.fetch = jest.fn((url: string, init?: RequestInit) => {
    if (String(url).endsWith("/cancel")) {
      cancelBodies.push(JSON.parse(String(init?.body ?? "{}")));
      return Promise.resolve({ ok: true, json: async () => ({ cancelled }) });
    }
    init?.signal?.addEventListener("abort", () => {
      aborted = true;
      rejectBody?.();
    });
    return new Promise((resolve) => {
      void admitted.then(() => {
        const body = new ReadableStream({
          start(controller) {
            rejectBody = () => controller.error(Object.assign(new Error("aborted"), { name: "AbortError" }));
          },
        });
        resolve(new Response(body, { status: 200, headers: { "X-Harness-Run-ID": "run-late" } }));
      });
    });
  }) as unknown as typeof fetch;
  const stream = adapter
    .streamMessage({ conversationId: SCOPE.conversationId, agentId: SCOPE.agentId, message: "Example" }, callbacks)
    .finally(() => { global.fetch = originalFetch; });
  return { adapter, stream, aborted: () => aborted, admit, cancelBodies };
}

describe.each([
  ["agui", AGUIStreamAdapter],
  ["custom", CustomStreamAdapter],
])("%s adapter deferred Stop", (_label, Adapter) => {
  it("reports a rejected cancellation and keeps following the run", async () => {
    const onDeferredStopResult = jest.fn();
    const harness = startFencedStream(Adapter as unknown as new () => StreamAdapter, false, { onDeferredStopResult });

    harness.adapter.requestCancelOnAdmission?.(SCOPE);
    harness.admit();
    // Let the admitted response, the cancel request and its reply settle.
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(harness.cancelBodies.at(-1)).toMatchObject({ conversation_id: SCOPE.conversationId, agent_id: SCOPE.agentId, run_id: "run-late" });
    // The server refused the Stop, so the turn is still live and the client has
    // to keep reading it instead of detaching.
    expect(onDeferredStopResult).toHaveBeenCalledWith(false, "run-late");
    expect(harness.aborted()).toBe(false);

    harness.adapter.abort();
    await harness.stream.catch(() => {});
  });

  it("stops following the run when the deferred cancellation is accepted", async () => {
    const onDeferredStopResult = jest.fn();
    const harness = startFencedStream(Adapter as unknown as new () => StreamAdapter, true, { onDeferredStopResult });

    harness.adapter.requestCancelOnAdmission?.(SCOPE);
    harness.admit();
    await harness.stream.catch(() => {});

    expect(harness.cancelBodies.at(-1)).toMatchObject({ conversation_id: SCOPE.conversationId, agent_id: SCOPE.agentId, run_id: "run-late" });
    expect(onDeferredStopResult).toHaveBeenCalledWith(true, "run-late");
    expect(harness.aborted()).toBe(true);
  });
});
