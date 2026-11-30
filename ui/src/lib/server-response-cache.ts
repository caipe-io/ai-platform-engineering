import { NextRequest, NextResponse } from "next/server";

import { getOrLoad, type CachePolicy, type CacheResult } from "@/lib/server-cache";

interface JsonPayload {
  body: unknown;
  status: number;
  headers: Array<[string, string]>;
}

interface JsonResponseOptions {
  cacheableStatus?: (status: number) => boolean;
  cacheableResponse?: (response: NextResponse) => boolean;
  decorate?: (response: NextResponse, result: CacheResult<unknown>) => NextResponse;
}

class UncacheableResponse extends Error {
  constructor(readonly response: NextResponse, readonly owner: symbol) {
    super("Response is not cacheable");
  }
}

export async function withCachedJsonResponse(
  policy: CachePolicy,
  key: unknown,
  compute: () => Promise<NextResponse>,
  options: JsonResponseOptions = {},
): Promise<NextResponse> {
  if (policy.freshMs <= 0 && !options.decorate) return compute();
  const owner = Symbol();
  try {
    const result = await getOrLoad<JsonPayload>(policy, key, async () => {
      const response = await compute();
      const cacheable = options.cacheableStatus?.(response.status) ?? response.ok;
      if (
        !cacheable || options.cacheableResponse?.(response) === false ||
        response.headers.has("set-cookie") || response.headers.has("x-caipe-cache-bypass")
      ) {
        throw new UncacheableResponse(response, owner);
      }
      try {
        return {
          body: await response.clone().json(),
          status: response.status,
          headers: [...response.headers.entries()],
        };
      } catch {
        throw new UncacheableResponse(response, owner);
      }
    });
    const response = NextResponse.json(result.value.body, {
      status: result.value.status,
      headers: result.value.headers,
    });
    if (options.decorate) return options.decorate(response, result);
    response.headers.set("x-caipe-cache", result.state);
    return response;
  } catch (error) {
    if (error instanceof UncacheableResponse) {
      if (error.response.headers.has("set-cookie")) {
        if (error.owner === owner) return error.response;
        return (await getOrLoad({ ...policy, freshMs: 0, staleMs: 0 }, key, compute)).value;
      }
      const clone = error.response.clone();
      return new NextResponse(clone.body, { status: clone.status, statusText: clone.statusText, headers: clone.headers });
    }
    throw error;
  }
}

export function withRouteResponseCache(
  request: NextRequest,
  policy: Pick<CachePolicy, "namespace" | "freshMs" | "maxEntries">,
  key: unknown,
  compute: () => Promise<NextResponse>,
  options: Pick<JsonResponseOptions, "cacheableStatus" | "cacheableResponse"> = {},
): Promise<NextResponse> {
  if (policy.freshMs <= 0 || request.nextUrl.searchParams.get("refresh") === "true") return compute();
  return withCachedJsonResponse({
    ...policy,
    staleMs: policy.freshMs,
    loadPool: "routes",
    allowLocalOnContention: true,
  }, key, compute, options);
}

export function envTtlMs(name: string, defaultMs: number): number {
  const raw = process.env[name];
  if (!raw && process.env.NODE_ENV === "test") return 0;
  if (!raw) return defaultMs;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : defaultMs;
}
