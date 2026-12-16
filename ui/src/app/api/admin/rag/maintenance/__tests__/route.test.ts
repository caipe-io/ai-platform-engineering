/** @jest-environment node */

import { NextRequest } from "next/server";

import { ApiError, getAuthFromBearerOrSession, requireRbacPermission } from "@/lib/api-middleware";
import { GET, POST } from "../route";

jest.mock("@/lib/api-middleware", () => ({
  ...jest.requireActual("@/lib/api-middleware"),
  getAuthFromBearerOrSession: jest.fn(),
  requireRbacPermission: jest.fn(),
}));
jest.mock("@/lib/config", () => ({ getConfig: () => true }));

const session = { authMethod: "session", principalType: "oidc_user", sub: "example-admin", accessToken: "example-access-token" } as const;
const user = { email: "admin@example.test", name: "Example Admin", role: "admin" };
const mockAuth = jest.mocked(getAuthFromBearerOrSession);
const mockFetch = jest.fn();
const pause = { action: "pause" };
const resume = { action: "resume", pause_id: "a".repeat(32) };

function request(body?: unknown, contentType = "application/json") {
  return new NextRequest("https://ui.example.test/api/admin/rag/maintenance", body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": contentType }, body: JSON.stringify(body),
  });
}

beforeEach(() => {
  jest.replaceProperty(process, "env", { ...process.env, RAG_SERVER_URL: "https://rag.example.test/" });
  delete process.env.RAG_ADMIN_MTLS_ORIGIN;
  delete process.env.RAG_ADMIN_SERVER_URL;
  jest.spyOn(global, "fetch").mockImplementation(mockFetch.mockReset());
  mockAuth.mockReset().mockResolvedValue({ user, session });
  jest.mocked(requireRbacPermission).mockReset();
});
afterEach(() => jest.restoreAllMocks());

it("requires a human super administrator with admin UI access for status and actions", async () => {
  mockAuth.mockResolvedValue({ user: { ...user, role: "user" }, session });
  expect((await GET(request())).status).toBe(403);
  const unauthorized = request(pause);
  const parse = jest.spyOn(unauthorized, "json");
  expect((await POST(unauthorized)).status).toBe(403);
  expect(parse).not.toHaveBeenCalled();
  mockAuth.mockResolvedValue({ user, session: { ...session, authMethod: "bearer" } });
  expect((await POST(request(resume))).status).toBe(403);
  mockAuth.mockResolvedValue({ user, session });
  jest.mocked(requireRbacPermission).mockRejectedValue(new ApiError("Denied", 403));
  expect((await POST(request(pause))).status).toBe(403);
  expect(requireRbacPermission).toHaveBeenCalledWith(session, "admin_ui", "admin");
  expect(mockFetch).not.toHaveBeenCalled();
});

it("requires an explicit JSON action and a scoped resume", async () => {
  for (const body of [{ action: "drain" }, { action: "resume" }, { ...resume, pause_id: {} }, { ...pause, actor: "other" }]) {
    expect((await POST(request(body))).status).toBe(400);
  }
  expect((await POST(request(pause, "text/plain"))).status).toBe(415);
  expect(mockFetch).not.toHaveBeenCalled();
});

it.each([pause, resume])("forwards only the approved $action, using the signed-in user token", async (body) => {
  const status = { paused: true, pause_id: resume.pause_id, commands: 1, writers: 2, claims: 3, jobs: 4, queued: 5 };
  mockFetch.mockResolvedValue(Response.json({ ...status, actor: "private" }));
  const result = await POST(request(body));
  expect(result.headers.get("Cache-Control")).toBe("private, no-store");
  expect(await result.json()).toEqual({ success: true, data: status });
  expect(mockFetch).toHaveBeenCalledWith("https://rag.example.test/v1/admin/maintenance", expect.objectContaining({
    method: "POST", body: JSON.stringify(body),
    headers: expect.objectContaining({ Authorization: "Bearer example-access-token" }),
  }));
});

it("redacts backend denials and refuses incomplete drain counts", async () => {
  mockFetch.mockResolvedValueOnce(Response.json({ detail: "private" }, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ paused: true, pause_id: resume.pause_id }));
  const denied = await GET(request());
  expect(denied.status).toBe(403);
  expect(await denied.text()).not.toContain("private");
  expect((await GET(request())).status).toBe(502);
});

it.each(["http://localhost:9446", "http://rag-server:9446"])("blocks both admin methods on unprotected %s", async (server) => {
  process.env.RAG_SERVER_URL = server;
  const read = await GET(request());
  expect(read.status).toBe(503);
  expect(await read.json()).toMatchObject({ code: "RAG_ADMIN_TRANSPORT" });
  expect((await POST(request(pause))).status).toBe(503);
  expect(mockFetch).not.toHaveBeenCalled();
});

it("forwards credentials only to the exact operator-verified mesh origin", async () => {
  const server = "http://rag.example.test:9446";
  process.env.RAG_ADMIN_MTLS_ORIGIN = server;
  process.env.RAG_SERVER_URL = "http://rag.example.test:9447";
  expect((await POST(request(pause))).status).toBe(503);
  process.env.RAG_SERVER_URL = "http://other.example.test:9446";
  expect((await GET(request())).status).toBe(503);
  expect(mockFetch).not.toHaveBeenCalled();

  process.env.RAG_SERVER_URL = server + "/";
  mockFetch.mockResolvedValueOnce(Response.json({ paused: false }));
  const result = await GET(request());
  expect(result.status).toBe(200);
  expect(mockFetch).toHaveBeenCalledWith(`${server}/v1/admin/maintenance`, expect.objectContaining({
    redirect: "error",
    headers: expect.objectContaining({ Authorization: "Bearer example-access-token" }),
  }));
});

it.each([false, true])(
  "uses HTTPS with a base path for both admin methods (dedicated endpoint: %s)",
  async (dedicated) => {
    const server = "https://rag.example.test/api";
    process.env.RAG_SERVER_URL = dedicated ? "http://rag-server:9446" : server + "/";
    if (dedicated) process.env.RAG_ADMIN_SERVER_URL = server + "/";
    mockFetch.mockResolvedValueOnce(Response.json({ paused: false }))
      .mockResolvedValueOnce(Response.json({ paused: false }, { status: 200 }));
    expect((await GET(request())).status).toBe(200);
    expect((await POST(request(pause))).status).toBe(200);
    for (const method of ["GET", "POST"]) {
      expect(mockFetch).toHaveBeenCalledWith(`${server}/v1/admin/maintenance`, expect.objectContaining({
        method,
        redirect: "error",
        headers: expect.objectContaining({ Authorization: "Bearer example-access-token" }),
      }));
    }
  },
);

it("rejects an unprotected admin override without falling back to ingestion", async () => {
  process.env.RAG_ADMIN_SERVER_URL = "http://rag.example.test:9446";
  process.env.RAG_ADMIN_MTLS_ORIGIN = process.env.RAG_ADMIN_SERVER_URL;
  expect((await GET(request())).status).toBe(503);
  expect(mockFetch).not.toHaveBeenCalled();
});

it("rejects a public HTTP fallback before forwarding the session", async () => {
  delete process.env.RAG_SERVER_URL;
  process.env.NEXT_PUBLIC_RAG_URL = "http://rag.example.test:9446";
  expect((await GET(request())).status).toBe(503);
  expect(mockFetch).not.toHaveBeenCalled();
});

it.each([
  "malformed", "ftp://rag.example.test", "https://user@rag.example.test",
  "http://user:password@rag.example.test", "http://rag-server:9446?x=1", "https://rag.example.test/path#fragment",
])("rejects unsafe admin URL %s before sending a token", async (server) => {
  process.env.RAG_SERVER_URL = server;
  const result = await GET(request());
  expect(result.status).toBe(503);
  expect(await result.json()).toMatchObject({ code: "RAG_ADMIN_TRANSPORT" });
  expect((await POST(request(pause))).status).toBe(503);
  expect(mockFetch).not.toHaveBeenCalled();
});
