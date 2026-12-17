/** @jest-environment node */
import { AGUIStreamAdapter } from '../clients/browser-agui-consumer';
import { CustomStreamAdapter } from '../clients/browser-custom-consumer';

describe.each([
  ['agui', AGUIStreamAdapter, 'RUN_FINISHED'],
  ['custom', CustomStreamAdapter, 'done'],
] as const)('%s refresh recovery', (_protocol, Adapter, terminal) => {
  it('keeps an admitted subscription open until the server confirms Stop', async () => {
    const adapter = new Adapter();
    const received = Promise.withResolvers<void>();
    const onCancelled = jest.fn(), onDone = jest.fn(), onError = jest.fn();
    let controller: ReadableStreamDefaultController<Uint8Array>;
    let streamSignal: AbortSignal | undefined;
    const body = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
      if (String(_url).endsWith('/cancel')) return Response.json({ cancelled: false, cancellation_requested: true });
      streamSignal = init?.signal as AbortSignal;
      return new Response(body, { headers: { 'X-Harness-Run-ID': 'example-run' } });
    });
    try {
      const stream = adapter.streamMessage({ conversationId: 'example-chat', agentId: 'example-agent', message: 'Example' }, {
        onRawEvent: () => received.resolve(), onCancelled, onDone, onError,
      });
      controller!.enqueue(new TextEncoder().encode('event: heartbeat\ndata: {}\n\n'));
      await received.promise;
      expect(await adapter.cancelStream('example-chat', 'example-agent')).toBe(true);
      expect(streamSignal?.aborted).toBe(false);
      expect(onCancelled).not.toHaveBeenCalled();
      controller!.enqueue(new TextEncoder().encode(`event: ${terminal}\ndata: {"outcome":"cancelled"}\n\n`));
      controller!.close();
      await stream;
      expect(onCancelled).toHaveBeenCalledTimes(1);
      expect(onDone).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
    } finally { fetchMock.mockRestore(); }
  });

  it('cancels the run that was admitted after Stop was pressed', async () => {
    const adapter = new Adapter();
    const onContent = jest.fn();
    const response = Promise.withResolvers<Response>();
    const cancelCalls: string[] = [];
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).endsWith('/cancel')) {
        cancelCalls.push(String(init?.body ?? ''));
        return Response.json({ cancelled: false, cancellation_requested: true });
      }
      return response.promise;
    });
    let terminalController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const body = new ReadableStream<Uint8Array>({ start(controller) { terminalController = controller; } });
    const bodyTerminal = () => {
      terminalController?.enqueue(new TextEncoder().encode(`event: ${terminal}\ndata: {"outcome":"cancelled"}\n\n`));
      terminalController?.close();
    };
    try {
      const stream = adapter.streamMessage({ conversationId: 'example-chat', agentId: 'example-agent', message: 'Example' }, { onContent });
      // Stop arrives before the server has acknowledged the run, so the cancel
      // sent at that moment finds nothing to cancel.
      expect(adapter.canRecoverOnRefresh).toBe(false);
      adapter.requestCancelOnAdmission({ conversationId: 'example-chat', agentId: 'example-agent' });
      response.resolve(new Response(body, { headers: { 'X-Harness-Run-ID': 'example-run' } }));
      await Promise.resolve();
      // The cancel is accepted, but the run only releases its session when it
      // ends, so the client keeps following it until then.
      bodyTerminal();
      await stream;
      expect(cancelCalls).toHaveLength(1);
      expect(JSON.parse(cancelCalls[0])).toMatchObject({
        conversation_id: 'example-chat',
        agent_id: 'example-agent',
        // The fence targets the run this turn was admitted as, so a late Stop
        // cannot cancel a newer turn that has since become active.
        run_id: 'example-run',
      });
      expect(onContent).not.toHaveBeenCalled();
    } finally { fetchMock.mockRestore(); }
  });

  it('leaves a run alone when Stop arrives but no run is admitted', async () => {
    const adapter = new Adapter();
    const cancelCalls: string[] = [];
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
      if (String(url).endsWith('/cancel')) {
        cancelCalls.push(String(url));
        return Response.json({ cancelled: false });
      }
      return new Response(`event: ${terminal}\ndata: {"outcome":"success"}\n\n`);
    });
    try {
      const stream = adapter.streamMessage({ conversationId: 'example-chat', agentId: 'example-agent', message: 'Example' }, {});
      adapter.requestCancelOnAdmission({ conversationId: 'example-chat', agentId: 'example-agent' });
      await stream;
      expect(cancelCalls).toHaveLength(0);
    } finally { fetchMock.mockRestore(); }
  });

  it('closes a fenced stream the server never admits', async () => {
    jest.useFakeTimers();
    const adapter = new Adapter();
    const onDeferredStopResult = jest.fn();
    const cancelCalls: string[] = [];
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation((url, init) => {
      if (String(url).endsWith('/cancel')) {
        cancelCalls.push(String(url));
        return Promise.resolve(Response.json({ cancelled: false }));
      }
      // The start request never answers, and honours the abort signal.
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      });
    });
    try {
      const stream = adapter.streamMessage({ conversationId: 'example-chat', agentId: 'example-agent', message: 'Example' }, { onDeferredStopResult });
      adapter.requestCancelOnAdmission({ conversationId: 'example-chat', agentId: 'example-agent' });
      jest.advanceTimersByTime(30_000);
      await stream;
      // Nothing was admitted, so there is nothing to cancel, but the connection
      // must not stay open for good and the Stop must not end without an outcome.
      expect(cancelCalls).toHaveLength(0);
      expect(onDeferredStopResult).toHaveBeenCalledWith(false, null);
    } finally {
      fetchMock.mockRestore();
      jest.useRealTimers();
    }
  });

  it('closes a stream that Stop reaches after its headers when no run was admitted', async () => {
    const adapter = new Adapter();
    const received = Promise.withResolvers<void>();
    let controller: ReadableStreamDefaultController<Uint8Array>;
    let streamSignal: AbortSignal | undefined;
    const body = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
    const cancelCalls: string[] = [];
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).endsWith('/cancel')) {
        cancelCalls.push(String(url));
        return Response.json({ cancelled: false });
      }
      streamSignal = init?.signal as AbortSignal;
      // No X-Harness-Run-ID: a compatibility stream whose headers already arrived.
      return new Response(body, { headers: {} });
    });
    try {
      const stream = adapter.streamMessage({ conversationId: 'example-chat', agentId: 'example-agent', message: 'Example' }, {
        onRawEvent: () => received.resolve(),
      });
      controller!.enqueue(new TextEncoder().encode('event: heartbeat\ndata: {}\n\n'));
      await received.promise;
      adapter.requestCancelOnAdmission({ conversationId: 'example-chat', agentId: 'example-agent' });
      // Admission already resolved without a run, so there is nothing to fence
      // and the open connection has to close now.
      expect(streamSignal?.aborted).toBe(true);
      expect(cancelCalls).toHaveLength(0);
      controller!.close();
      await stream.catch(() => undefined);
    } finally { fetchMock.mockRestore(); }
  });

  it('cancels a run the server admitted before answering an error', async () => {
    const adapter = new Adapter();
    const cancelBodies: string[] = [];
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).endsWith('/cancel')) {
        cancelBodies.push(String(init?.body ?? ''));
        return Response.json({ cancelled: true });
      }
      // Admitted, then the event subscription fails.
      if (String(url).includes('/events/stream')) {
        // Recovery follows the admitted run until it releases its session.
        return new Response(`event: ${terminal}\ndata: {"outcome":"cancelled"}\n\n`);
      }
      return Response.json({ error: 'event subscription failed' }, {
        status: 503,
        headers: { 'X-Harness-Run-ID': 'example-run' },
      });
    });
    try {
      const stream = adapter.streamMessage({ conversationId: 'example-chat', agentId: 'example-agent', message: 'Example' }, {});
      adapter.requestCancelOnAdmission({ conversationId: 'example-chat', agentId: 'example-agent' });
      await stream;
      expect(cancelBodies).toHaveLength(1);
      expect(JSON.parse(cancelBodies[0])).toMatchObject({ conversation_id: 'example-chat', run_id: 'example-run' });
    } finally { fetchMock.mockRestore(); }
  });

  it.each([true, false])('uses server run admission (admitted=%s)', async admitted => {
    const adapter = new Adapter();
    const onRuntime = jest.fn();
    const response = Promise.withResolvers<Response>();
    const received = Promise.withResolvers<void>();
    let controller: ReadableStreamDefaultController<Uint8Array>;
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
    const fetchMock = jest.spyOn(global, 'fetch').mockReturnValue(response.promise);
    try {
      const stream = adapter.streamMessage({ conversationId: 'example-chat', agentId: 'example-agent', message: 'Example' }, {
        onRawEvent: () => received.resolve(),
        onRuntime,
      });
      expect(adapter.canRecoverOnRefresh).toBe(false);
      response.resolve(new Response(body, { headers: admitted ? { 'X-Harness-Run-ID': 'example-run', 'X-Harness-ID': 'claude_code_acp' } : {} }));
      controller!.enqueue(encoder.encode('event: heartbeat\ndata: {}\n\n'));
      await received.promise;
      expect(adapter.canRecoverOnRefresh).toBe(admitted);
      if (admitted) expect(onRuntime).toHaveBeenCalledWith("claude_code_acp");
      else expect(onRuntime).not.toHaveBeenCalled();
      controller!.enqueue(encoder.encode(`event: ${terminal}\ndata: {"outcome":"success"}\n\n`));
      controller!.close();
      await stream;

      // A subsequent request must wait for its own admission confirmation.
      const nextResponse = Promise.withResolvers<Response>();
      fetchMock.mockReturnValueOnce(nextResponse.promise);
      const next = adapter.streamMessage({ conversationId: 'example-chat', agentId: 'example-agent', message: 'Next' }, {});
      expect(adapter.canRecoverOnRefresh).toBe(false);
      nextResponse.resolve(new Response(`event: ${terminal}\ndata: {"outcome":"success"}\n\n`));
      await next;
      expect(adapter.canRecoverOnRefresh).toBe(false);
    } finally {
      fetchMock.mockRestore();
    }
  });
});
