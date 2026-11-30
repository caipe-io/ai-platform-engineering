/** @jest-environment node */

import { NextRequest, NextResponse } from "next/server";

const mockGetAuth = jest.fn();
const mockFilterResources = jest.fn();

jest.mock("@/lib/api-middleware", () => ({
  getAuthFromBearerOrSession: (...args: unknown[]) => mockGetAuth(...args),
  successResponse: (data: unknown) => NextResponse.json({ success: true, data }),
  withErrorHandler: (handler: (request: NextRequest) => Promise<Response>) => handler,
}));
jest.mock("@/lib/mongodb", () => ({
  getCollection: async () => ({
    findOne: async () => null,
    find: () => ({ sort: () => ({ toArray: async () => [{ _id: "primary" }, { _id: "secondary" }] }) }),
  }),
}));
jest.mock("@/lib/rbac/openfga", () => ({ writeOpenFgaTuples: jest.fn() }));
jest.mock("@/lib/rbac/baseline-access", () => ({
  getBaselineFgaProfile: jest.fn(),
  baselineBootstrapTuples: () => [],
}));
jest.mock("@/lib/rbac/agent-ownership-scope", () => ({
  filterAgentsByOwnershipScopeForSession: (_session: unknown, agents: unknown[]) => agents,
}));
jest.mock("@/lib/rbac/resource-authz", () => ({
  subjectFromSession: (session: { sub: string }) => `user:${session.sub}`,
  filterResourcesByPermission: (...args: unknown[]) => mockFilterResources(...args),
}));
jest.mock("@/lib/agentic-apps/agent-catalog", () => ({
  projectAgentAppIdentity: (agents: unknown[]) => agents,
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
    expect(mockFilterResources).toHaveBeenCalledTimes(1);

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
