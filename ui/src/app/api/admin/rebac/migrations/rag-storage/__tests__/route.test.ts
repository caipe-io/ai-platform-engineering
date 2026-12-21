/** @jest-environment node */

import { NextRequest } from "next/server";

import { ApiError } from "@/lib/api-middleware";
import { getConfig } from "@/lib/config";

import { GET as listMigrations } from "../../route";
import { requireMigrationAdmin } from "../../_lib";
import { GET, POST } from "../route";

jest.mock("../../_lib");
jest.mock("@/lib/rbac/migrations/registry", () => ({
  listReleaseMigrations: async () => ({ migrations: [{ id: "schema" }], completed_migrations: [] }),
}));
jest.mock("@/lib/config", () => ({ getConfig: jest.fn() }));

const session = { authMethod: "session", principalType: "oidc_user", sub: "example-admin", accessToken: "example-access-token" } as const;
const user = { email: "admin@example.test", name: "Example Admin", role: "admin" };
const validConfirmation = { backup_verified: true, drain_id: "d".repeat(32) };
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
  jest.replaceProperty(process, "env", { ...process.env, RAG_SERVER_URL: "https://rag.example.test/" });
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
    headers: { Authorization: "Bearer example-access-token", "X-RAG-Migration-Version": "2" },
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

it("distinguishes a missing status endpoint from disabled RAG", async () => {
  mockFetch.mockResolvedValue(new Response(null, { status: 404 }));
  const older = await GET(request());
  expect(older.status).toBe(503);
  jest.mocked(getConfig).mockReturnValue(false);
  const disabled = await GET(request());
  expect(await disabled.json()).toEqual({ success: true, data: { state: "unconfigured", writes_paused: false } });
  expect(mockFetch).toHaveBeenCalledTimes(1);
});

it("requires a literal backup confirmation and a JSON request", async () => {
  expect((await POST(request({ legacy_writers_stopped: true, backup_verified: "true" }))).status).toBe(400);
  expect((await POST(request(validConfirmation, "text/plain"))).status).toBe(415);
  expect(mockFetch).not.toHaveBeenCalled();
});

it("forwards only approved confirmation fields and returns an accepted migration", async () => {
  mockFetch.mockResolvedValue(Response.json({
    state: "running", writes_paused: true, stage: "snapshot", snapshot_path: "example-secret",
  }, { status: 202 }));

  expect((await POST(request({ ...validConfirmation, redis_url: "example-untrusted" }))).status).toBe(400);
  const result = await POST(request(validConfirmation));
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

it("accepts the legacy drain only and rejects runtime maintenance", async () => {
  for (const action of ["pause", "resume"]) {
    expect((await POST(request({ action }))).status).toBe(400);
  }
  expect(mockFetch).not.toHaveBeenCalled();
  mockFetch.mockResolvedValue(Response.json({ state: "running", writes_paused: true }, { status: 202 }));
  expect((await POST(request({ action: "drain" }))).status).toBe(202);
  expect(mockFetch).toHaveBeenCalledWith(upstreamUrl, expect.objectContaining({ body: JSON.stringify({ action: "drain" }) }));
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

it("only forwards a scoped stop and returns safe activity and counts", async () => {
  const run_id = "a".repeat(32);
  expect((await POST(request({ action: "stop" }))).status).toBe(400);
  expect((await POST(request({ action: "stop", run_id: { $ne: null } }))).status).toBe(400);
  expect(mockFetch).not.toHaveBeenCalled();
  const progress = { completed: 10, total: 50, entries: 0, size: 0 };
  mockFetch.mockResolvedValue(Response.json({
    state: "running", writes_paused: true, stopping: true, run_id, progress: { ...progress, raw: "private" },
    activity: [{ name: "stopping", at: "2026-01-01T00:00:00Z", details: "private" }, { name: "private", at: "2026-01-01T00:00:00Z" }],
  }, { status: 202 }));
  const result = await POST(request({ action: "stop", run_id }));
  expect(mockFetch.mock.calls[0][1].body).toBe(JSON.stringify({ action: "stop", run_id }));
  expect((await result.json()).data).toEqual({
    state: "running", writes_paused: true, stopping: true, run_id, progress,
    activity: [{ name: "stopping", at: "2026-01-01T00:00:00.000Z" }],
  });
});

it.each(["http://localhost:9446", "http://rag-server:9446", "https://rag.example.test/api"])(
  "uses the configured endpoint %s for both admin methods without following redirects",
  async (server) => {
    process.env.RAG_SERVER_URL = server + "/";
    mockFetch.mockResolvedValueOnce(Response.json({ state: "ready", writes_paused: true, drained: false }))
      .mockResolvedValueOnce(Response.json({ state: "ready", writes_paused: true, drained: false }, { status: 202 }));
    expect((await GET(request())).status).toBe(200);
    expect((await POST(request(validConfirmation))).status).toBe(202);
    for (const method of ["GET", "POST"]) {
      expect(mockFetch).toHaveBeenCalledWith(`${server}/v1/admin/migrations/redis-to-mongo`, expect.objectContaining({
        method,
        redirect: "error",
        headers: expect.objectContaining({ Authorization: "Bearer example-access-token" }),
      }));
    }
  },
);

it.each([
  "malformed", "ftp://rag.example.test", "https://user@rag.example.test",
  "http://user:password@rag.example.test", "http://rag-server:9446?x=1", "https://rag.example.test/path#fragment",
])("rejects unsafe admin URL %s before sending a token", async (server) => {
  process.env.RAG_SERVER_URL = server;
  const result = await GET(request());
  expect(result.status).toBe(503);
  expect(await result.json()).toMatchObject({ code: "RAG_ADMIN_TRANSPORT" });
  expect((await POST(request(validConfirmation))).status).toBe(503);
  expect(mockFetch).not.toHaveBeenCalled();
});

it("blocks an older server and requires a valid drain identity", async () => {
  mockFetch.mockResolvedValue(Response.json({ state: "ready", writes_paused: true }));
  const result = await GET(request());
  expect((await result.json()).data).toMatchObject({ state: "blocked", reason: "upgrade_required" });
  for (const body of [{ backup_verified: true }, { ...validConfirmation, drain_id: {} }]) {
    expect((await POST(request(body))).status).toBe(400);
  }
  expect(mockFetch).toHaveBeenCalledTimes(1);
});

function guidedList() {
  return new NextRequest("https://ui.example.test/api/admin/rebac/migrations?include_guided=true");
}

it("keeps the legacy schema list safe for clients that plan every implemented entry", async () => {
  for (const query of ["", "?include_completed=true"]) {
    const request = new NextRequest("https://ui.example.test/api/admin/rebac/migrations" + query);
    const { data } = await (await listMigrations(request)).json();
    expect(data).toEqual({ migrations: [{ id: "schema" }], completed_migrations: [] });
  }
  expect(mockFetch).not.toHaveBeenCalled();
});

it("checks migration privileges and never forwards a bearer-only session from the list", async () => {
  mockRequireMigrationAdmin.mockRejectedValueOnce(new ApiError("Denied", 403));
  expect((await listMigrations(guidedList())).status).toBe(403);
  mockRequireMigrationAdmin.mockResolvedValueOnce({ user, session: { ...session, authMethod: "bearer" } });
  const { data } = await (await listMigrations(guidedList())).json();
  expect(data).toMatchObject({ rag_check_failed: true, migrations: [{ id: "schema" }] });
  expect(mockFetch).not.toHaveBeenCalled();
});

it("warns on a missing migration endpoint even with RAG enabled", async () => {
  mockFetch.mockResolvedValue(new Response(null, { status: 404 }));
  const { data } = await (await listMigrations(guidedList())).json();
  expect(data).toMatchObject({ rag_check_failed: true, migrations: [{ id: "schema" }] });
});

it.each(["ready", "running", "stopped", "blocked", "failed"])("lists a %s cutover without exposing the drain credential", async (state) => {
  mockFetch.mockResolvedValue(Response.json({ state, writes_paused: true, drained: true, drain_id: "d".repeat(32) }));
  const response = await listMigrations(guidedList());
  const { data } = await response.json();
  expect(data.migrations[0]).toMatchObject({ id: "redis-to-mongo", kind: "guided", rag_state: state });
  expect(data.migrations[0]).not.toHaveProperty("drain_id");
  expect(data.completed_migrations).toEqual([]);
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
});

it.each(["verified", "live"])("projects the durable %s result into completed updates", async (state) => {
  mockFetch.mockImplementation(async () => Response.json({ state, writes_paused: false, verified_records: 3768 }));
  const { data } = await (await listMigrations(guidedList())).json();
  expect(data.migrations).toEqual([{ id: "schema" }]);
  expect(data.completed_migrations).toEqual([expect.objectContaining({ status: "completed", verified_records: 3768 })]);
  const all = new NextRequest("https://ui.example.test/api/admin/rebac/migrations?include_guided=true&include_completed=true");
  expect((await (await listMigrations(all)).json()).data.migrations[0].id).toBe("redis-to-mongo");
});

it("keeps schema updates available on a RAG error and omits fresh installs", async () => {
  mockFetch.mockRejectedValueOnce(new Error("unavailable"))
    .mockResolvedValueOnce(Response.json({ state: "not_needed", writes_paused: false }));
  for (const failed of [true, false]) {
    const { data } = await (await listMigrations(guidedList())).json();
    expect(data).toMatchObject({ rag_check_failed: failed, migrations: [{ id: "schema" }], completed_migrations: [] });
  }
});
