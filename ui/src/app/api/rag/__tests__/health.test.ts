/** @jest-environment node */

import { NextRequest } from "next/server";
import { GET } from "../[...path]/route";

jest.mock("@/lib/auth-config", () => ({ authOptions: {} }));
jest.mock("@/lib/mongodb", () => ({ getCollection: jest.fn() }));

function requestHealth() {
  return GET(new NextRequest("https://example.test/api/rag/healthz"), {
    params: Promise.resolve({ path: ["healthz"] }),
  });
}

describe("RAG readiness proxy", () => {
  let mockFetch: jest.SpiedFunction<typeof fetch>;

  beforeEach(() => {
    jest.replaceProperty(process, "env", {
      ...process.env,
      RAG_ENABLED: "true",
      RAG_SERVER_URL: "http://rag.example.test",
    });
    mockFetch = jest.spyOn(globalThis, "fetch").mockReset();
  });

  afterEach(() => jest.restoreAllMocks());

  it("returns readiness and configuration from the RAG server", async () => {
    const data = { status: "healthy", config: { graph_rag_enabled: false } };
    mockFetch.mockResolvedValue(Response.json(data));

    const response = await requestHealth();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(data);
    expect(mockFetch).toHaveBeenCalledWith("http://rag.example.test/healthz", {
      method: "GET",
      signal: expect.any(AbortSignal),
    });
  });

  it("reports a disabled backend without probing it", async () => {
    process.env.RAG_ENABLED = "false";

    const response = await requestHealth();

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: "unhealthy", code: "RAG_DISABLED" });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("reports a refused connection without exposing the upstream error", async () => {
    mockFetch.mockRejectedValue(new TypeError("connect ECONNREFUSED 192.0.2.1:9446"));

    const response = await requestHealth();

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      status: "unhealthy",
      code: "RAG_SERVER_UNAVAILABLE",
    });
  });

  it("reports an unready upstream even when it returns a gateway error page", async () => {
    mockFetch.mockResolvedValue(new Response("Service Unavailable", { status: 503 }));

    const response = await requestHealth();

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      status: "unhealthy",
      code: "RAG_SERVER_UNAVAILABLE",
    });
  });

  it("preserves an upstream authorization failure", async () => {
    const data = { detail: "Forbidden" };
    mockFetch.mockResolvedValue(Response.json(data, { status: 403 }));

    const response = await requestHealth();

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual(data);
  });
});
