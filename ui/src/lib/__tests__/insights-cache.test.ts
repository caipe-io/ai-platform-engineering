/** @jest-environment node */

import { NextRequest, NextResponse } from "next/server";

import { feedbackRangeBounds, insightsFilterKey, insightsScopeKey, withInsightsResponseCache } from "@/lib/insights-cache";
import { getOrLoad, resetServerCacheForTests } from "@/lib/server-cache";
import { withRouteResponseCache } from "@/lib/server-response-cache";

describe("Insights cache boundaries", () => {
  beforeEach(async () => {
    delete process.env.CAIPE_CACHE_REDIS_URL;
    process.env.ADMIN_STATS_CACHE_TTL_MS = "60000";
    await resetServerCacheForTests();
  });

  afterEach(() => {
    delete process.env.ADMIN_STATS_CACHE_TTL_MS;
    jest.restoreAllMocks();
  });

  it("canonicalizes set filters without session or refresh values", () => {
    expect(insightsFilterKey(new URLSearchParams("channel=secondary,primary&refresh=true&page=1&include_bots=false")))
      .toEqual({ channel: "primary,secondary" });
    expect(insightsFilterKey(new URLSearchParams("rating=negative&page=2&limit=50&source=slack"), ["rating", "page", "limit"]))
      .toEqual({ source: "slack" });
  });

  it("preserves user and team order because the first email spelling wins", () => {
    expect(insightsFilterKey(new URLSearchParams("user=primary@example.test,Primary@example.test")))
      .not.toEqual(insightsFilterKey(new URLSearchParams("user=Primary@example.test,primary@example.test")));
    expect(insightsFilterKey(new URLSearchParams("team=secondary,primary")))
      .not.toEqual(insightsFilterKey(new URLSearchParams("team=primary,secondary")));
  });

  it("shares full-admin scope and isolates personal and simulation scope", () => {
    expect(insightsScopeKey({ fullAdmin: true, subject: "primary" }))
      .toBe(insightsScopeKey({ fullAdmin: true, subject: "secondary" }));
    expect(insightsScopeKey({ fullAdmin: false, subject: "primary", channelNames: ["example"] }))
      .not.toBe(insightsScopeKey({ fullAdmin: false, subject: "secondary", channelNames: ["example"] }));
    expect(insightsScopeKey({ fullAdmin: true, simulation: "primary" }))
      .not.toBe(insightsScopeKey({ fullAdmin: true }));
    expect(insightsScopeKey({ fullAdmin: false, subject: "primary", channelNames: ["primary", "secondary"] }))
      .toBe(insightsScopeKey({ fullAdmin: false, subject: "primary", channelNames: ["secondary", "primary"] }));
  });

  it("preserves scalar whitespace when route parsing treats it as significant", () => {
    expect(insightsFilterKey(new URLSearchParams("source=slack%20")))
      .not.toEqual(insightsFilterKey(new URLSearchParams("source=slack")));
    expect(insightsFilterKey(new URLSearchParams("include_bots=%20true")))
      .not.toEqual(insightsFilterKey(new URLSearchParams("include_bots=true")));
  });

  it("uses relative presets and preserves exact custom ranges", () => {
    const bounds = feedbackRangeBounds(new URLSearchParams("range=7d"));
    expect(Date.parse(bounds.to!) - Date.parse(bounds.from!)).toBe(7 * 86_400_000);
    expect(feedbackRangeBounds(new URLSearchParams("from=2026-01-01T00:00:00.001Z&to=2026-01-02T00:00:00.002Z")))
      .toEqual({ from: "2026-01-01T00:00:00.001Z", to: "2026-01-02T00:00:00.002Z" });
    expect(() => feedbackRangeBounds(new URLSearchParams("range=invalid"))).toThrow("Invalid feedback date range");
    expect(() => feedbackRangeBounds(new URLSearchParams("range=constructor"))).toThrow("Invalid feedback date range");
    expect(() => feedbackRangeBounds(new URLSearchParams("from=invalid"))).toThrow("Invalid feedback date range");
  });

  it("shares authorized data across caller headers and exposes data age", async () => {
    const load = jest.fn(async () => NextResponse.json({ success: true, data: { total: 3 } }));
    const first = new NextRequest("https://example.test/api/admin/stats?section=overview", { headers: { authorization: "Bearer primary" } });
    const second = new NextRequest(first.url, { headers: { cookie: "session=secondary" } });
    await withInsightsResponseCache(first, "insights.stats", { fullAdmin: true }, load);
    const result = await withInsightsResponseCache(second, "insights.stats", { fullAdmin: true }, load);
    expect(load).toHaveBeenCalledTimes(1);
    expect(result.headers.get("x-caipe-cache")).toBe("hit");
    expect(result.headers.get("x-caipe-cache-age")).toBe("0");
    expect(result.headers.get("cache-control")).toBe("private, no-store");
  });

  it("does not retry or cache a failed computation", async () => {
    const load = jest.fn(async () => NextResponse.json({ error: "unavailable" }, { status: 503, headers: { "retry-after": "2" } }));
    const request = new NextRequest("https://example.test/api/admin/stats");
    const response = await withInsightsResponseCache(request, "insights.stats", { fullAdmin: true }, load);
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("2");
    expect(load).toHaveBeenCalledTimes(1);
    await withInsightsResponseCache(request, "insights.stats", { fullAdmin: true }, load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("returns an uncacheable legacy response without a second database call", async () => {
    const load = jest.fn(async () => NextResponse.json({ error: "unavailable" }, { status: 503 }));
    const request = new NextRequest("https://example.test/api/example");
    const response = await withRouteResponseCache(request, { namespace: "example", freshMs: 60_000 }, "sample", load);
    expect(response.status).toBe(503);
    expect(load).toHaveBeenCalledTimes(1);
    expect(await response.json()).toEqual({ error: "unavailable" });
  });

  it("does not replay a request-specific cookie on a shared load", async () => {
    const request = new NextRequest("https://example.test/api/example");
    const policy = { namespace: "cookie-test", freshMs: 60_000 };
    const response = (value: string) => NextResponse.json({ value }, { headers: { "set-cookie": `session=${value}` } });
    const [first, second] = await Promise.all([
      withRouteResponseCache(request, policy, "sample", async () => response("primary")),
      withRouteResponseCache(request, policy, "sample", async () => response("secondary")),
    ]);
    expect(first.headers.get("set-cookie")).toBe("session=primary");
    expect(second.headers.get("set-cookie")).toBe("session=secondary");
    expect(first.headers.has("x-caipe-cache")).toBe(false);
    expect(second.headers.has("x-caipe-cache")).toBe(false);
  });

  it("keeps a bypassed response private to its caller during a shared load", async () => {
    const request = new NextRequest("https://example.test/api/example");
    const policy = { namespace: "bypass-test", freshMs: 60_000 };
    const [first, second] = await Promise.all([
      withRouteResponseCache(request, policy, "sample", async () =>
        NextResponse.json({ value: "primary" }, { headers: { "x-caipe-cache-bypass": "degraded" } })),
      withRouteResponseCache(request, policy, "sample", async () => NextResponse.json({ value: "secondary" })),
    ]);
    expect(await first.json()).toEqual({ value: "primary" });
    expect(await second.json()).toEqual({ value: "secondary" });
    expect(second.headers.has("x-caipe-cache-bypass")).toBe(false);
  });

  it("keeps operational routes available while the Insights pool is busy", async () => {
    const environment = jest.replaceProperty(process, "env", {
      ...process.env, CAIPE_CACHE_LOAD_CONCURRENCY: "1", CAIPE_CACHE_LOAD_DEADLINE_MS: "20",
    });
    const request = new NextRequest("https://example.test/api/example");
    const policy = { namespace: "coordination-test", freshMs: 60_000 };
    let release: () => void = () => undefined;
    const first = getOrLoad({ ...policy, staleMs: policy.freshMs }, "busy", async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return { status: "finished" };
    });
    await new Promise(setImmediate);
    try {
      const loader = jest.fn(async () => NextResponse.json({ status: "available" }));
      const second = await withRouteResponseCache(request, policy, "separate", loader);
      expect(await second.json()).toEqual({ status: "available" });
      expect(second.headers.get("x-caipe-cache")).toBe("miss");
      expect(loader).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await first;
      environment.restore();
    }
  });

  it("does not cache a degraded successful response", async () => {
    const load = jest.fn(async () => NextResponse.json({ data: {} }, { headers: { "x-caipe-cache-bypass": "degraded" } }));
    const request = new NextRequest("https://example.test/api/admin/stats");
    await withInsightsResponseCache(request, "insights.stats", { fullAdmin: true }, load);
    await withInsightsResponseCache(request, "insights.stats", { fullAdmin: true }, load);
    expect(load).toHaveBeenCalledTimes(2);
  });
});
