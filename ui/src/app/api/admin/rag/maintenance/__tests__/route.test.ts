/** @jest-environment node */

import { NextRequest } from "next/server";
import { getRagServerUrl } from "@/lib/rag-source-ingestion.server";

import { ApiError, getAuthFromBearerOrSession, requireRbacPermission } from "@/lib/api-middleware";
import { GET, POST } from "../route";

jest.mock("@/lib/api-middleware", () => ({
  ...jest.requireActual("@/lib/api-middleware"),
  getAuthFromBearerOrSession: jest.fn(),
  requireRbacPermission: jest.fn(),
}));
jest.mock("@/lib/config", () => ({ getConfig: () => true }));
jest.mock("@/lib/rag-source-ingestion.server", () => ({ getRagServerUrl: jest.fn(() => "https://rag.example.test/") }));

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


it("does not send an admin token to an unprotected HTTP service", async () => {
  jest.mocked(getRagServerUrl).mockReturnValueOnce("http://unprotected.example.test:9446");
  const response = await GET(request());
  expect(response.status).toBe(503);
  expect((await response.json()).code).toBe("RAG_ADMIN_TRANSPORT");
  expect(mockFetch).not.toHaveBeenCalled();
});

it("limits transparent mTLS to the exact configured origin", async () => {
  jest.replaceProperty(process, "env", { ...process.env, RAG_ADMIN_MTLS_ORIGIN: "http://rag-server:9446" });
  jest.mocked(getRagServerUrl).mockReturnValueOnce("http://rag-server:9447").mockReturnValueOnce("http://rag-server:9446/");
  mockFetch.mockResolvedValue(Response.json({ paused: false }));
  const denied = await POST(request(pause));
  expect(denied.status).toBe(503);
  expect(mockFetch).not.toHaveBeenCalled();
  const allowed = await GET(request());
  expect(allowed.status).toBe(200);
  expect(mockFetch).toHaveBeenCalledWith("http://rag-server:9446/v1/admin/maintenance", expect.objectContaining({ redirect: "error" }));
});
