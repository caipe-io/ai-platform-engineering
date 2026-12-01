/** @jest-environment node */

import { NextRequest } from "next/server";

import { ApiError } from "@/lib/api-middleware";
import { getConfig } from "@/lib/config";

import { requireMigrationAdmin } from "../../_lib";
import { GET, POST } from "../route";

jest.mock("../../_lib");
jest.mock("@/lib/config", () => ({ getConfig: jest.fn() }));
jest.mock("@/lib/rag-source-ingestion.server", () => ({ getRagServerUrl: () => "https://rag.example.test/" }));

const session = { authMethod: "session", principalType: "oidc_user", sub: "example-admin", accessToken: "example-access-token" } as const;
const user = { email: "admin@example.test", name: "Example Admin", role: "admin" };
const validConfirmation = { legacy_writers_stopped: true, backup_verified: true };
const upstreamUrl = "https://rag.example.test/v1/admin/migrations/redis-to-mongo";
const mockRequireMigrationAdmin = jest.mocked(requireMigrationAdmin);
const mockFetch = jest.fn();

function request(body?: unknown, contentType = "application/json") {
  return new NextRequest("https://ui.example.test/api/admin/rebac/migrations/rag-storage", body === undefined ? {} : {
    method: "POST",
    headers: { "Content-Type": contentType },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  mockFetch.mockReset();
  jest.spyOn(global, "fetch").mockImplementation(mockFetch);
  mockRequireMigrationAdmin.mockReset().mockResolvedValue({ user, session });
  jest.mocked(getConfig).mockReturnValue(true);
});

afterEach(() => jest.restoreAllMocks());

it("returns a redacted, non-cacheable migration status using the authenticated admin token", async () => {
  mockFetch.mockResolvedValue(Response.json({
    state: "live",
    writes_paused: false,
    verified_records: 15,
    verified_at: "2026-01-01T00:00:00Z",
    reason: "unexpected-detail",
    digest: "example-digest",
    connection: "example-secret",
  }));

  const result = await GET(request());
  expect(result.headers.get("Cache-Control")).toBe("private, no-store");
  expect(await result.json()).toEqual({
    success: true,
    data: { state: "live", writes_paused: false, verified_records: 15, verified_at: "2026-01-01T00:00:00.000Z" },
  });
  expect(mockFetch).toHaveBeenCalledWith(upstreamUrl, expect.objectContaining({
    method: "GET",
    headers: { Authorization: "Bearer example-access-token" },
    cache: "no-store",
    redirect: "error",
  }));
});

it("requires the existing migration admin permission before reaching RAG", async () => {
  mockRequireMigrationAdmin.mockRejectedValue(new ApiError("Denied", 403));
  const result = await GET(request());
  expect(result.status).toBe(403);
  expect(result.headers.get("Cache-Control")).toBe("private, no-store");
  expect(mockFetch).not.toHaveBeenCalled();
});

it.each([
  { authMethod: "bearer" as const },
  { principalType: "service_account" as const },
  { accessToken: undefined },
])("rejects a caller without a signed-in human administrator session", async (override) => {
  mockRequireMigrationAdmin.mockResolvedValue({ user, session: { ...session, ...override } });
  const result = await POST(request(validConfirmation));
  expect(result.status).toBe(403);
  expect(mockFetch).not.toHaveBeenCalled();
});

it("treats older RAG images as unconfigured and skips RAG when disabled", async () => {
  mockFetch.mockResolvedValue(new Response(null, { status: 404 }));
  const older = await GET(request());
  expect(await older.json()).toEqual({ success: true, data: { state: "unconfigured", writes_paused: false } });
  jest.mocked(getConfig).mockReturnValue(false);
  const disabled = await GET(request());
  expect(await disabled.json()).toEqual({ success: true, data: { state: "unconfigured", writes_paused: false } });
  expect(mockFetch).toHaveBeenCalledTimes(1);
});

it("requires both literal confirmations and a JSON request", async () => {
  expect((await POST(request({ legacy_writers_stopped: true, backup_verified: "true" }))).status).toBe(400);
  expect((await POST(request(validConfirmation, "text/plain"))).status).toBe(415);
  expect(mockFetch).not.toHaveBeenCalled();
});

it("forwards only approved confirmation fields and returns an accepted migration", async () => {
  mockFetch.mockResolvedValue(Response.json({
    state: "running", writes_paused: true, stage: "snapshot", snapshot_path: "example-secret",
  }, { status: 202 }));

  const result = await POST(request({ ...validConfirmation, redis_url: "example-untrusted" }));
  expect(result.status).toBe(202);
  expect(await result.json()).toEqual({
    success: true,
    data: { state: "running", writes_paused: true, stage: "snapshot" },
  });
  expect(mockFetch).toHaveBeenCalledWith(upstreamUrl, expect.objectContaining({
    method: "POST",
    body: JSON.stringify(validConfirmation),
  }));
});

it("redacts upstream rejections and connection errors", async () => {
  mockFetch
    .mockResolvedValueOnce(Response.json({ detail: "example-secret" }, { status: 409 }))
    .mockRejectedValueOnce(new Error("example-secret"));

  const blocked = await POST(request(validConfirmation));
  expect(blocked.status).toBe(409);
  expect(await blocked.text()).not.toContain("example-secret");
  const unavailable = await GET(request());
  expect(unavailable.status).toBe(503);
  expect(unavailable.headers.get("Cache-Control")).toBe("private, no-store");
  expect(await unavailable.text()).not.toContain("example-secret");
});
