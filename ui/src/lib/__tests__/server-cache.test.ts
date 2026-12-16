/** @jest-environment node */

import { createClient } from "redis";

import { getCacheMetrics, getOrLoad, resetServerCacheForTests } from "@/lib/server-cache";

jest.mock("redis", () => ({ createClient: jest.fn() }));

const policy = { namespace: "insights:test", freshMs: 100, staleMs: 500 };

function mockRedisCommands(commands: { get?: jest.Mock; mGet?: jest.Mock; set?: jest.Mock; eval?: jest.Mock }) {
  process.env.CAIPE_CACHE_REDIS_URL = "redis://example.test:6379";
  jest.mocked(createClient).mockReturnValue({
    isOpen: true,
    on: jest.fn(),
    connect: jest.fn().mockResolvedValue(undefined),
    get: jest.fn().mockResolvedValue(null),
    mGet: jest.fn().mockResolvedValue([null, "owner"]),
    set: jest.fn().mockResolvedValue("OK"),
    eval: jest.fn().mockResolvedValue(1),
    close: jest.fn().mockResolvedValue(undefined),
    destroy: jest.fn(),
    ...commands,
  } as unknown as ReturnType<typeof createClient>);
}

describe("server cache", () => {
  beforeEach(async () => {
    delete process.env.CAIPE_CACHE_REDIS_URL;
    delete process.env.CAIPE_CACHE_LOAD_CONCURRENCY;
    delete process.env.CAIPE_CACHE_LOAD_DEADLINE_MS;
    await resetServerCacheForTests();
  });

  afterEach(() => jest.restoreAllMocks());

  it("uses deterministic keys for object key order", async () => {
    const loader = jest.fn().mockResolvedValue({ answer: 42 });
    await getOrLoad(policy, { b: 2, a: 1 }, loader);
    const result = await getOrLoad(policy, { a: 1, b: 2 }, loader);

    expect(loader).toHaveBeenCalledTimes(1);
    expect(result.state).toBe("hit");
  });

  it("keeps local-only loads, forced refreshes and in-flight work separate from Redis", async () => {
    mockRedisCommands({});
    jest.mocked(createClient).mockClear();
    const privatePolicy = { ...policy, localOnly: true };
    const loader = jest.fn().mockResolvedValue("private");
    await getOrLoad(privatePolicy, "same", loader);
    expect((await getOrLoad(privatePolicy, "same", loader)).state).toBe("hit");
    await getOrLoad({ ...privatePolicy, forceRefresh: true }, "same", loader);
    expect(loader).toHaveBeenCalledTimes(2);
    expect(createClient).not.toHaveBeenCalled();

    const [local, shared] = await Promise.all([
      getOrLoad(privatePolicy, "same", loader),
      getOrLoad(policy, "same", async () => "shared"),
    ]);
    expect(local.value).toBe("private");
    expect(shared.value).toBe("shared");
    expect(createClient).toHaveBeenCalledTimes(1);
  });

  it("bounds each namespace independently", async () => {
    const loader = jest.fn().mockResolvedValue({ answer: 42 });
    await getOrLoad({ ...policy, maxEntries: 2 }, "first", loader);
    await getOrLoad({ ...policy, maxEntries: 2 }, "second", loader);
    await getOrLoad({ ...policy, namespace: "test:health", maxEntries: 1 }, "only", loader);
    await expect(getOrLoad(policy, "first", loader)).resolves.toMatchObject({ state: "hit" });
    await expect(getOrLoad(policy, "second", loader)).resolves.toMatchObject({ state: "hit" });
    expect(loader).toHaveBeenCalledTimes(3);
  });

  it("coalesces local concurrent loads", async () => {
    let resolveLoader: (value: { answer: number }) => void;
    const loader = jest.fn(
      () => new Promise<{ answer: number }>((resolve) => { resolveLoader = resolve; }),
    );
    const first = getOrLoad(policy, "same", loader);
    const second = getOrLoad(policy, "same", loader);
    await new Promise(setImmediate);
    resolveLoader!({ answer: 42 });

    expect((await first).state).toBe("miss");
    expect((await second).state).toBe("shared");
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("coalesces a route fallback after one fresh window if the lease is still held", async () => {
    jest.useFakeTimers();
    mockRedisCommands({ set: jest.fn().mockResolvedValue(null) });
    const routePolicy = { ...policy, loadPool: "routes", allowLocalOnContention: true } as const;
    const loader = jest.fn().mockResolvedValue({ answer: 42 });
    try {
      const pending = Promise.all([
        getOrLoad(routePolicy, "contended", loader),
        getOrLoad(routePolicy, "contended", loader),
      ]);
      await jest.advanceTimersByTimeAsync(policy.freshMs);
      expect(loader).toHaveBeenCalledTimes(1);
      const [first, second] = await pending;
      expect(first).toMatchObject({ value: { answer: 42 }, state: "miss" });
      expect(second).toMatchObject({ value: { answer: 42 }, state: "shared" });
    } finally {
      jest.useRealTimers();
    }
  });

  it("stops waiting when a route owner releases without publishing and honors a later publication", async () => {
    const mGet = jest.fn()
      .mockResolvedValueOnce([null, null])
      .mockImplementation(async () => [JSON.stringify({ computedAt: Date.now(), value: "published" }), null]);
    mockRedisCommands({ set: jest.fn().mockResolvedValue(null), mGet });
    const routePolicy = { ...policy, freshMs: 5_000, staleMs: 5_000, loadPool: "routes", allowLocalOnContention: true } as const;
    const loader = jest.fn().mockResolvedValue("fallback");

    await expect(getOrLoad(routePolicy, "contended", loader)).resolves.toMatchObject({ value: "fallback" });
    await expect(getOrLoad(routePolicy, "contended", loader)).resolves.toMatchObject({ value: "published" });
    expect(mGet).toHaveBeenCalledTimes(2);
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("forces a load when an ordinary in-flight read returns a cached value", async () => {
    const loader = jest.fn().mockResolvedValueOnce({ answer: 1 }).mockResolvedValueOnce({ answer: 2 });
    await getOrLoad(policy, "force-local", loader);

    const ordinary = getOrLoad(policy, "force-local", loader);
    const forced = getOrLoad({ ...policy, forceRefresh: true }, "force-local", loader);
    await expect(ordinary).resolves.toMatchObject({ value: { answer: 1 }, state: "hit" });
    await expect(forced).resolves.toMatchObject({ value: { answer: 2 }, state: "miss" });
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("serves a stale snapshot while refreshing", async () => {
    const now = jest.spyOn(Date, "now");
    now.mockReturnValue(1_000);
    await getOrLoad(policy, "stale", async () => ({ answer: 1 }));
    now.mockReturnValue(1_101);
    const loader = jest.fn().mockResolvedValue({ answer: 2 });

    const stale = await getOrLoad(policy, "stale", loader);
    expect(stale).toMatchObject({ value: { answer: 1 }, state: "stale" });
    await Promise.resolve();
    await Promise.resolve();
    now.mockReturnValue(1_102);
    expect((await getOrLoad(policy, "stale", loader)).value).toEqual({ answer: 2 });
  });

  it("keeps one background refresh while stale callers continue", async () => {
    const now = jest.spyOn(Date, "now");
    now.mockReturnValue(1_000);
    await getOrLoad(policy, "single-refresh", async () => ({ answer: 1 }));
    now.mockReturnValue(1_101);
    let resolveLoader: (value: { answer: number }) => void;
    const loader = jest.fn(() => new Promise<{ answer: number }>((resolve) => { resolveLoader = resolve; }));

    expect((await getOrLoad(policy, "single-refresh", loader)).state).toBe("stale");
    await new Promise(setImmediate);
    expect((await getOrLoad(policy, "single-refresh", loader)).state).toBe("stale");
    expect(loader).toHaveBeenCalledTimes(1);
    resolveLoader!({ answer: 2 });
  });

  it("removes timed-out loader waiters before waking later work", async () => {
    process.env.CAIPE_CACHE_LOAD_CONCURRENCY = "1";
    process.env.CAIPE_CACHE_LOAD_DEADLINE_MS = "20";
    let releaseFirst: (value: { answer: number }) => void;
    const first = getOrLoad(policy, "queue-first", () => new Promise<{ answer: number }>((resolve) => { releaseFirst = resolve; }));
    await new Promise(setImmediate);
    await expect(getOrLoad(policy, "queue-expired", async () => ({ answer: 2 }))).rejects.toThrow("queue deadline");
    const third = getOrLoad(policy, "queue-live", async () => ({ answer: 3 }));
    releaseFirst!({ answer: 1 });

    await expect(first).resolves.toMatchObject({ value: { answer: 1 } });
    await expect(third).resolves.toMatchObject({ value: { answer: 3 } });
  });

  it("bypasses caching when freshMs is disabled", async () => {
    const loader = jest.fn().mockResolvedValue({ answer: 42 });
    await getOrLoad({ ...policy, freshMs: 0, staleMs: 0 }, "disabled", loader);
    await getOrLoad({ ...policy, freshMs: 0, staleMs: 0 }, "disabled", loader);

    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("honors a reduced hard TTL for an existing local snapshot", async () => {
    const now = jest.spyOn(Date, "now");
    now.mockReturnValue(1_000);
    await getOrLoad(policy, "reduced-ttl", async () => ({ answer: 1 }));
    now.mockReturnValue(1_100);

    const result = await getOrLoad({ ...policy, freshMs: 10, staleMs: 50 }, "reduced-ttl", async () => ({ answer: 2 }));

    expect(result).toMatchObject({ value: { answer: 2 }, state: "miss" });
  });

  it("does not retain failed loads", async () => {
    const loader = jest.fn().mockRejectedValueOnce(new Error("example failure")).mockResolvedValue({ answer: 42 });
    await expect(getOrLoad(policy, "failure", loader)).rejects.toThrow("example failure");
    await expect(getOrLoad(policy, "failure", loader)).resolves.toMatchObject({ state: "miss" });
    expect(getCacheMetrics().loadFailures).toBe(1);
  });

  it("returns and locally caches successful loads when Redis goes down during publish", async () => {
    mockRedisCommands({ eval: jest.fn().mockRejectedValue(new Error("Redis unavailable")) });
    const loader = jest.fn().mockResolvedValue({ answer: 42 });

    await expect(getOrLoad(policy, "redis-unavailable", loader)).resolves.toMatchObject({
      value: { answer: 42 }, state: "miss",
    });
    await expect(getOrLoad(policy, "redis-unavailable", loader)).resolves.toMatchObject({
      value: { answer: 42 }, state: "hit",
    });
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("returns a successful load without saving it locally if another worker takes the lease", async () => {
    mockRedisCommands({ eval: jest.fn().mockResolvedValue(0) });
    const loader = jest.fn().mockResolvedValueOnce({ answer: 1 }).mockResolvedValueOnce({ answer: 2 });

    await expect(getOrLoad(policy, "lease-lost", loader)).resolves.toMatchObject({ value: { answer: 1 } });
    await expect(getOrLoad(policy, "lease-lost", loader)).resolves.toMatchObject({ value: { answer: 2 } });
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("loads locally when Redis fails while another worker holds the lease", async () => {
    mockRedisCommands({
      set: jest.fn().mockResolvedValue(null),
      mGet: jest.fn().mockRejectedValue(new Error("Redis unavailable")),
    });
    const loader = jest.fn().mockResolvedValue({ answer: 42 });

    await expect(getOrLoad(policy, "redis-wait-outage", loader)).resolves.toMatchObject({
      value: { answer: 42 }, state: "miss",
    });
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("waits for a new Redis snapshot when a force refresh loses the lease", async () => {
    const computedAt = Date.now();
    const previous = JSON.stringify({ computedAt, revision: "previous", value: { answer: 1 } });
    const replacement = JSON.stringify({ computedAt, revision: "replacement", value: { answer: 2 } });
    mockRedisCommands({
      set: jest.fn().mockResolvedValue(null),
      get: jest.fn().mockResolvedValue(previous),
      mGet: jest.fn().mockResolvedValueOnce([previous, "owner"]).mockResolvedValue([replacement, null]),
    });
    const loader = jest.fn();

    await expect(getOrLoad(
      { ...policy, freshMs: 10_000, staleMs: 20_000, forceRefresh: true }, "force-redis", loader,
    )).resolves.toMatchObject({ value: { answer: 2 } });
    expect(loader).not.toHaveBeenCalled();
  });
});
