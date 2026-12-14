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
  /** Ends the admitted run's stream with its terminal event. */
  finish: () => void;
  cancelBodies: Array<Record<string, unknown>>;
}

/**
 * Start a stream that stays unacknowledged until `admit()` is called and ends
 * only when `finish()` is called, with a cancel endpoint that answers
 * `cancelled`.
 */
function startFencedStream(
  Adapter: new () => StreamAdapter,
  cancelled: boolean,
  terminalEvent: string,
  callbacks: StreamCallbacks,
  terminalData: Record<string, unknown> = { outcome: "cancelled" },
): Harness {
  const adapter = new Adapter();
  const cancelBodies: Array<Record<string, unknown>> = [];
  let aborted = false;
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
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
      controller?.error(Object.assign(new Error("aborted"), { name: "AbortError" }));
    });
    const body = new ReadableStream<Uint8Array>({
      start(c) { controller = c; },
    });
    void admitted.then(() => {
      // The response is admitted, but its body stays quiet until the test ends it.
    });
    return new Promise((resolve) => {
      void admitted.then(() => {
        resolve(new Response(body, { status: 200, headers: { "X-Harness-Run-ID": "run-late" } }));
      });
    });
  }) as unknown as typeof fetch;
  const stream = adapter
    .streamMessage({ conversationId: SCOPE.conversationId, agentId: SCOPE.agentId, message: "Example" }, callbacks)
    .finally(() => { global.fetch = originalFetch; });
  const finish = () => {
    controller?.enqueue(new TextEncoder().encode(`event: ${terminalEvent}\ndata: ${JSON.stringify(terminalData)}\n\n`));
    controller?.close();
  };
  return { adapter, stream, aborted: () => aborted, admit, finish, cancelBodies };
}

describe.each([
  ["agui", AGUIStreamAdapter, "RUN_FINISHED", "RUN_ERROR"],
  ["custom", CustomStreamAdapter, "done", "error"],
])("%s adapter deferred Stop", (_label, Adapter, terminalEvent, errorEvent) => {
  it("reports a rejected cancellation and keeps following the run", async () => {
    const onDeferredStopResult = jest.fn();
    const harness = startFencedStream(Adapter as unknown as new () => StreamAdapter, false, terminalEvent, { onDeferredStopResult });

    harness.adapter.requestCancelOnAdmission?.(SCOPE);
    harness.admit();
    // Let the admitted response, the cancel request and its reply settle.
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(harness.cancelBodies.at(-1)).toMatchObject({
      conversation_id: SCOPE.conversationId, agent_id: SCOPE.agentId, run_id: "run-late",
    });
    // The server refused the Stop, so the turn is still live and the client has
    // to keep reading it instead of detaching.
    expect(onDeferredStopResult).toHaveBeenCalledWith(false, "run-late");
    expect(harness.aborted()).toBe(false);

    harness.finish();
    await harness.stream.catch(() => {});
  });

  it("keeps following an accepted cancellation until the producer releases the run", async () => {
    const onDeferredStopResult = jest.fn();
    const harness = startFencedStream(Adapter as unknown as new () => StreamAdapter, true, terminalEvent, { onDeferredStopResult });

    harness.adapter.requestCancelOnAdmission?.(SCOPE);
    harness.admit();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(harness.cancelBodies.at(-1)).toMatchObject({
      conversation_id: SCOPE.conversationId, agent_id: SCOPE.agentId, run_id: "run-late",
    });
    // Accepted is not released: the producer may still be draining, so the turn
    // stays open and the release is reported only when the run ends.
    expect(onDeferredStopResult).not.toHaveBeenCalled();
    expect(harness.aborted()).toBe(false);

    harness.finish();
    await harness.stream.catch(() => {});
    expect(onDeferredStopResult).toHaveBeenCalledWith(true, "run-late");
  });

  it("keeps the admitted run when a rejected Stop meets an error start response", async () => {
    const onDeferredStopResult = jest.fn();
    const adapter = new (Adapter as unknown as new () => StreamAdapter)();
    const cancelBodies: string[] = [];
    const originalFetch = global.fetch;
    global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/cancel")) {
        cancelBodies.push(String(init?.body ?? ""));
        return { ok: true, json: async () => ({ cancelled: false }) };
      }
      if (String(url).includes("/events/stream")) {
        // Recovery follows the run the start request had already admitted.
        return new Response(`event: ${terminalEvent}\ndata: {"outcome":"cancelled"}\n\n`, { status: 200 });
      }
      // Admitted, then the event subscription fails.
      return new Response(JSON.stringify({ error: "event subscription failed" }), {
        status: 503,
        headers: { "X-Harness-Run-ID": "run-late" },
      });
    }) as unknown as typeof fetch;
    try {
      const stream = adapter.streamMessage(
        { conversationId: SCOPE.conversationId, agentId: SCOPE.agentId, message: "Example" },
        { onDeferredStopResult },
      );
      adapter.requestCancelOnAdmission?.(SCOPE);
      await stream;

      expect(cancelBodies).toHaveLength(1);
      expect(JSON.parse(cancelBodies[0])).toMatchObject({ conversation_id: SCOPE.conversationId, run_id: "run-late" });
      // The run stayed reachable instead of being thrown away with the failed
      // start response, so the turn kept its Stop.
      expect(onDeferredStopResult).toHaveBeenCalledWith(false, "run-late");
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("reports an unknown release when recovery fails after an accepted Stop", async () => {
    const onDeferredStopResult = jest.fn();
    const adapter = new (Adapter as unknown as new () => StreamAdapter)();
    const originalFetch = global.fetch;
    global.fetch = jest.fn(async (url: string) => {
      if (String(url).endsWith("/cancel")) {
        return { ok: true, json: async () => ({ cancelled: true }) };
      }
      if (String(url).includes("/events/stream")) {
        // Recovery itself fails, so the release cannot be observed.
        throw new TypeError("network down");
      }
      return new Response(JSON.stringify({ error: "event subscription failed" }), {
        status: 503,
        headers: { "X-Harness-Run-ID": "run-late" },
      });
    }) as unknown as typeof fetch;
    try {
      const stream = adapter.streamMessage(
        { conversationId: SCOPE.conversationId, agentId: SCOPE.agentId, message: "Example" },
        { onDeferredStopResult },
      );
      adapter.requestCancelOnAdmission?.(SCOPE);
      await stream;

      // The Stop was accepted, but nothing confirmed the run released its
      // session: the turn keeps a retryable unconfirmed outcome instead of
      // being dropped as a failed connection.
      expect(onDeferredStopResult).toHaveBeenCalledWith(false, "run-late");
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("reports the Stop confirmed when the server cancels the run", async () => {
    const onDeferredStopResult = jest.fn();
    const onCancelled = jest.fn();
    const onError = jest.fn();
    const harness = startFencedStream(
      Adapter as unknown as new () => StreamAdapter, true, terminalEvent,
      { onDeferredStopResult, onCancelled, onError },
      { outcome: "cancelled" },
    );

    harness.adapter.requestCancelOnAdmission?.(SCOPE);
    harness.admit();
    await new Promise((resolve) => setTimeout(resolve, 20));
    harness.finish();
    await harness.stream.catch(() => {});

    // The run ended cancelled, so the release is confirmed, the turn is marked
    // cancelled, and it carries no unconfirmed-Stop warning.
    expect(onDeferredStopResult).toHaveBeenCalledWith(true, "run-late");
    expect(onCancelled).toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("reports the Stop unconfirmed when the run ends without a confirmed execution", async () => {
    const onDeferredStopResult = jest.fn();
    const onError = jest.fn();
    const warning = "The remote worker may still be running; its session remains reserved";
    const harness = startFencedStream(
      Adapter as unknown as new () => StreamAdapter, true, errorEvent, { onDeferredStopResult, onError },
      _label === "agui" ? { message: warning, code: "execution_unconfirmed" } : { error: warning, code: "execution_unconfirmed" },
    );

    harness.adapter.requestCancelOnAdmission?.(SCOPE);
    harness.admit();
    await new Promise((resolve) => setTimeout(resolve, 20));
    harness.finish();
    await harness.stream.catch(() => {});

    // The harness keeps the session reserved because the worker may still be
    // running, so the accepted Stop is not a confirmed cancellation: the turn
    // keeps the run and the server's warning for a retry.
    expect(onDeferredStopResult).toHaveBeenCalledWith(false, "run-late");
    expect(onError).toHaveBeenCalledWith(warning);
  });

  it("reports the Stop unconfirmed when reconnecting to the admitted run fails", async () => {
    const onDeferredStopResult = jest.fn();
    const adapter = new (Adapter as unknown as new () => StreamAdapter)();
    let admit: () => void = () => {};
    const admitted = new Promise<void>((resolve) => { admit = resolve; });
    const originalFetch = global.fetch;
    global.fetch = jest.fn(async (url: string) => {
      if (String(url).endsWith("/cancel")) {
        return { ok: true, json: async () => ({ cancelled: true }) };
      }
      if (String(url).includes("/events/stream")) {
        // The reconnect after the drop is refused, so the release is unobservable.
        return new Response(JSON.stringify({ error: "conversation is active in another runtime" }), { status: 409 });
      }
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          void admitted.then(() => c.error(new Error("connection lost")));
        },
      });
      return new Response(body, { status: 200, headers: { "X-Harness-Run-ID": "run-late" } });
    }) as unknown as typeof fetch;
    try {
      const stream = adapter
        .streamMessage({ conversationId: SCOPE.conversationId, agentId: SCOPE.agentId, message: "Example" }, { onDeferredStopResult })
        .catch(() => {});
      adapter.requestCancelOnAdmission?.(SCOPE);
      admit();
      await stream;

      // The 200 start admitted the run and the Stop was accepted, but nothing
      // confirmed the run released its session.
      expect(onDeferredStopResult).toHaveBeenCalledWith(false, "run-late");
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("reports a stalled cancel request as unconfirmed instead of hanging", async () => {
    jest.useFakeTimers();
    try {
      const onDeferredStopResult = jest.fn();
      const adapter = new (Adapter as unknown as new () => StreamAdapter)();
      let cancelCalls = 0;
      let aborted = false;
      let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
      let admit: () => void = () => {};
      const admitted = new Promise<void>((resolve) => { admit = resolve; });
      const originalFetch = global.fetch;
      global.fetch = jest.fn((url: string, init?: RequestInit) => {
        if (String(url).endsWith("/cancel")) {
          cancelCalls += 1;
          // A cancel request the server never answers.
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
            });
          });
        }
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          streamController?.error(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
        const body = new ReadableStream<Uint8Array>({ start(c) { streamController = c; } });
        return new Promise((resolve) => {
          void admitted.then(() => resolve(new Response(body, { status: 200, headers: { "X-Harness-Run-ID": "run-late" } })));
        });
      }) as unknown as typeof fetch;
      try {
        const stream = adapter
          .streamMessage({ conversationId: SCOPE.conversationId, agentId: SCOPE.agentId, message: "Example" }, { onDeferredStopResult })
          .catch(() => {});
        adapter.requestCancelOnAdmission?.(SCOPE);
        admit();
        await Promise.resolve();
        await Promise.resolve();
        // The cancel deadline expires: the Stop is reported unconfirmed and the
        // client keeps the run instead of waiting forever.
        await jest.advanceTimersByTimeAsync(10_001);
        expect(cancelCalls).toBeGreaterThan(0);
        expect(onDeferredStopResult).toHaveBeenCalledWith(false, "run-late");
        expect(aborted).toBe(false);
        adapter.abort();
        await stream;
      } finally {
        global.fetch = originalFetch;
      }
    } finally {
      jest.useRealTimers();
    }
  });
});
