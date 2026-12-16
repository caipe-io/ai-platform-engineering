/** @jest-environment node */

import { NextRequest, NextResponse } from "next/server";

const mockGetAuth = jest.fn();
const mockFilterResources = jest.fn();
const mockOwnership = jest.fn((_session: unknown, agents: unknown[]) => agents);
const mockProject = jest.fn((agents: unknown[]) => agents);
const mockWrite = jest.fn().mockResolvedValue({ enabled: true });
const mockConfig = jest.fn().mockResolvedValue(null);
const mockAgents = jest.fn().mockResolvedValue([{ _id: "primary" }, { _id: "secondary" }]);

jest.mock("@/lib/api-middleware", () => ({
  getAuthFromBearerOrSession: (...args: unknown[]) => mockGetAuth(...args),
  successResponse: (data: unknown) => NextResponse.json({ success: true, data }),
  withErrorHandler: (handler: (request: NextRequest) => Promise<Response>) => handler,
}));
jest.mock("@/lib/mongodb", () => ({
  getCollection: async () => ({
    findOne: mockConfig,
    find: () => ({ sort: () => ({ toArray: mockAgents }) }),
  }),
}));
jest.mock("@/lib/rbac/openfga", () => ({ writeOpenFgaTuples: (...args: unknown[]) => mockWrite(...args) }));
jest.mock("@/lib/rbac/baseline-access", () => ({
  getBaselineFgaProfile: async () => ({ member_grants: [] }),
  baselineMemberTuples: (subject: string) => [{ user: `user:${subject}`, relation: "member", object: "organization:example" }],
}));
jest.mock("@/lib/rbac/agent-ownership-scope", () => ({
  filterAgentsByOwnershipScopeForSession: (session: unknown, agents: unknown[]) => mockOwnership(session, agents),
}));
jest.mock("@/lib/rbac/resource-authz", () => ({
  filterResourcesByPermission: (...args: unknown[]) => mockFilterResources(...args),
}));
jest.mock("@/lib/agentic-apps/agent-catalog", () => ({
  projectAgentAppIdentity: (agents: unknown[]) => mockProject(agents),
}));

import { GET } from "../route";

it("authenticates each request and scopes available agents to the current session", async () => {
  const environment = jest.replaceProperty(process, "env", {
    ...process.env, DYNAMIC_AGENTS_AVAILABLE_CACHE_TTL_MS: "10000",
  });
  delete process.env.CAIPE_CACHE_REDIS_URL;
  delete process.env.CAIPE_UNSAFE_RBAC_BYPASS;
  const primarySession = { sub: "primary", role: "user" };
  mockGetAuth.mockResolvedValue({ session: primarySession });
  mockFilterResources.mockImplementation(async ({ sub, role }, agents) =>
    role === "admin" ? agents : agents.filter((agent: { _id: string }) => agent._id === sub));
  const request = new NextRequest("https://example.test/api/dynamic-agents/available");
  try {
    expect((await (await GET(request)).json()).data).toEqual([{ _id: "primary" }]);
    expect((await GET(request)).headers.get("x-caipe-cache")).toBe("hit");
    expect(mockGetAuth).toHaveBeenCalledTimes(2);
    expect(mockFilterResources).toHaveBeenCalledTimes(2);
    expect(mockWrite).toHaveBeenCalledTimes(2);

    mockFilterResources.mockResolvedValueOnce([]);
    expect((await (await GET(request)).json()).data).toEqual([]);
    mockOwnership.mockReturnValueOnce([]);
    expect((await (await GET(request)).json()).data).toEqual([]);
    mockProject.mockReturnValueOnce([]);
    expect((await (await GET(request)).json()).data).toEqual([]);
    expect(mockWrite).toHaveBeenCalledTimes(2);

    const refresh = await GET(new NextRequest(request.url + "?refresh=true"));
    expect(refresh.headers.has("x-caipe-cache")).toBe(false);
    expect(mockWrite).toHaveBeenCalledTimes(4);

    mockGetAuth.mockResolvedValueOnce({ session: { sub: "secondary", isServiceAccount: true } });
    await GET(request);
    expect(mockWrite).toHaveBeenCalledTimes(4);

    mockGetAuth.mockResolvedValueOnce({ session: { sub: "secondary", role: "user" } });
    expect((await (await GET(request)).json()).data).toEqual([{ _id: "secondary" }]);

    mockGetAuth.mockResolvedValueOnce({ session: { ...primarySession, role: "admin" } });
    expect((await (await GET(request)).json()).data).toEqual([{ _id: "primary" }, { _id: "secondary" }]);

    process.env.CAIPE_UNSAFE_RBAC_BYPASS = "true";
    mockFilterResources.mockImplementationOnce(async (_session, agents) => agents);
    const bypass = await GET(request);
    expect(bypass.headers.has("x-caipe-cache")).toBe(false);
    expect((await bypass.json()).data).toEqual([{ _id: "primary" }, { _id: "secondary" }]);
    delete process.env.CAIPE_UNSAFE_RBAC_BYPASS;
    expect((await (await GET(request)).json()).data).toEqual([{ _id: "primary" }]);

    mockGetAuth.mockRejectedValueOnce(new Error("session expired"));
    await expect(GET(request)).rejects.toThrow("session expired");
  } finally {
    environment.restore();
  }
});

it("repairs changed grants, retries failed repairs and preserves the default on a settings error", async () => {
  const environment = jest.replaceProperty(process, "env", {
    ...process.env, DYNAMIC_AGENTS_AVAILABLE_CACHE_TTL_MS: "10000",
  });
  delete process.env.CAIPE_CACHE_REDIS_URL;
  delete process.env.CAIPE_UNSAFE_RBAC_BYPASS;
  mockGetAuth.mockResolvedValue({ session: { sub: "example" } });
  mockFilterResources.mockImplementation(async (_session, agents) => agents);
  mockAgents.mockResolvedValue([{ _id: "example", visibility: "global" }]);
  const read = () => GET(new NextRequest("https://example.test/api/dynamic-agents/available"));
  const grant = { user: "user:*", relation: "user", object: "agent:example" };
  try {
    await read();
    expect(mockWrite).toHaveBeenLastCalledWith({ writes: [grant], deletes: [] });
    mockAgents.mockResolvedValue([{ _id: "example", visibility: "team" }]);
    mockWrite.mockRejectedValueOnce(new Error("temporary failure"));
    expect((await read()).headers.has("x-caipe-cache")).toBe(false);
    expect((await read()).headers.get("x-caipe-cache")).toBe("miss");
    expect(mockWrite).toHaveBeenLastCalledWith({ writes: [], deletes: [grant] });
    mockConfig.mockResolvedValueOnce({ default_agent_id: "example" });
    expect((await (await read()).json()).data).toHaveLength(1);
    expect(mockWrite).toHaveBeenLastCalledWith({ writes: [grant], deletes: [] });
    mockWrite.mockClear();
    mockConfig.mockRejectedValueOnce(new Error("settings unavailable"));
    expect((await read()).headers.has("x-caipe-cache")).toBe(false);
    expect(mockWrite).not.toHaveBeenCalled();
  } finally {
    environment.restore();
  }
});
