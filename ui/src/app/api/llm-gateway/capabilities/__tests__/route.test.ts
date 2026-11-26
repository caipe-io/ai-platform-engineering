/**
 * @jest-environment node
 */

import { NextRequest, NextResponse } from "next/server";

const mockGetAuthFromBearerOrSession = jest.fn();

jest.mock("@/lib/api-middleware", () => {
  const { ApiError } = jest.requireActual("@/lib/api-error");
  return {
    ApiError,
    getAuthFromBearerOrSession: (...args: unknown[]) => mockGetAuthFromBearerOrSession(...args),
    successResponse: (data: unknown, status = 200) => NextResponse.json({ success: true, data }, { status }),
    withErrorHandler:
      (handler: (request: NextRequest) => Promise<Response>) =>
      async (request: NextRequest) => {
        try {
          return await handler(request);
        } catch (error) {
          const status = (error as { statusCode?: number }).statusCode ?? 500;
          return NextResponse.json({ success: false, error: (error as Error).message }, { status });
        }
      },
  };
});

import { GET } from "../route";

const request = () => new NextRequest("http://localhost/api/llm-gateway/capabilities");

describe("GET /api/llm-gateway/capabilities", () => {
  const original = process.env.LLM_GATEWAY_ADAPTER;

  afterEach(() => {
    if (original === undefined) delete process.env.LLM_GATEWAY_ADAPTER;
    else process.env.LLM_GATEWAY_ADAPTER = original;
    jest.clearAllMocks();
  });

  it("returns no capabilities for the default none adapter", async () => {
    delete process.env.LLM_GATEWAY_ADAPTER;
    mockGetAuthFromBearerOrSession.mockResolvedValue({ session: { sub: "test-user", principalType: "user" } });

    const response = await GET(request());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, data: { adapter: "none", capabilities: [] } });
  });

  it("rejects scoped catalog credentials", async () => {
    mockGetAuthFromBearerOrSession.mockResolvedValue({ session: { sub: "test-user", principalType: "catalog_api_key" } });

    expect((await GET(request())).status).toBe(403);
  });

  it("requires authentication", async () => {
    const { ApiError } = jest.requireActual("@/lib/api-error");
    mockGetAuthFromBearerOrSession.mockRejectedValue(new ApiError("Unauthorized", 401));

    expect((await GET(request())).status).toBe(401);
  });

  it("reports a misconfigured adapter instead of hiding it", async () => {
    process.env.LLM_GATEWAY_ADAPTER = "example";
    mockGetAuthFromBearerOrSession.mockResolvedValue({ session: { sub: "test-user", principalType: "user" } });

    expect((await GET(request())).status).toBe(500);
  });
});
