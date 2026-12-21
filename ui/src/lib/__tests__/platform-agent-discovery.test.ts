/** @jest-environment node */

import { NextRequest } from "next/server";
import { listPlatformResources } from "@/lib/platform-changes.server";

const mockFind = jest.fn();
const mockProject = jest.fn();
const mockSort = jest.fn();
const mockToArray = jest.fn();
const mockApplyOwnershipScope = jest.fn();
const mockFilterPermission = jest.fn();

jest.mock("@/lib/mongodb", () => ({ getCollection: async () => ({ find: mockFind }) }));
jest.mock("@/lib/rbac/openfga-team-membership", () => ({ listUserTeamSlugs: async () => ["owner-team", "shared-team"] }));
jest.mock("@/lib/rbac/platform-default", () => ({ getPlatformDefaultAgentId: async () => "default" }));
jest.mock("@/lib/rbac/agent-ownership-scope", () => ({
  filterAgentsByOwnershipScopeForSession: (...args: unknown[]) => mockApplyOwnershipScope(...args),
}));
jest.mock("@/lib/rbac/resource-authz", () => ({
  filterResourcesByPermission: (...args: unknown[]) => mockFilterPermission(...args),
}));
jest.mock("@/lib/agentic-apps/agent-catalog", () => ({
  projectAgentAppIdentity: (agents: unknown[]) => agents,
}));

const request = new NextRequest("https://example.test/api/platform/resources/list");
const identity = { user: { email: "test-user@example.test" }, session: { sub: "test-user" } };

beforeEach(() => {
  jest.resetAllMocks();
  mockFind.mockReturnValue({ project: mockProject });
  mockProject.mockReturnValue({ sort: mockSort });
  mockSort.mockReturnValue({ async *[Symbol.asyncIterator]() { yield* await mockToArray(); } });
  mockToArray.mockResolvedValue([
    { _id: "default", name: "Default", visibility: "global", config_driven: true },
    { _id: "team-owned", name: "Team agent", description: "Example tasks", visibility: "team", owner_team_slug: "owner-team" },
    { _id: "team-shared", name: "Shared agent", visibility: "team", shared_with_teams: ["another-team", "shared-team"] },
    { _id: "personal", name: "My created agent", visibility: "global", owner_subject: "test-user" },
    { _id: "legacy-owner", name: "Legacy owner agent", visibility: "team", owner_subject: "test-user" },
    { _id: "foreign", name: "Foreign agent", visibility: "team" },
    { _id: "denied", name: "Denied agent", visibility: "global" },
  ]);
  mockApplyOwnershipScope.mockImplementation(async (_session, rows) => rows.filter((row: { _id: string }) => row._id !== "foreign"));
  mockFilterPermission.mockImplementation(async (_session, rows) => rows.filter((row: { _id: string }) => row._id !== "denied"));
});

it("lists catalog-visible agents including deployment-managed agents without exposing configuration", async () => {
  const result = await listPlatformResources(request, { kind: "agent" }, identity);

  expect(mockApplyOwnershipScope).toHaveBeenCalledWith(identity.session, expect.any(Array), "default");
  expect(mockFilterPermission).toHaveBeenCalledWith(identity.session, expect.any(Array), expect.objectContaining({
    type: "agent", action: "discover",
  }));
  expect(result.resources).toEqual([
    { resource_id: "default", name: "Default", configuration_source: "deployment", catalog_relationship: "global", created_by_you: false, visibility: "global" },
    { resource_id: "team-owned", name: "Team agent", configuration_source: "caipe", catalog_relationship: "team_owner", created_by_you: false, visibility: "team" },
    { resource_id: "team-shared", name: "Shared agent", configuration_source: "caipe", catalog_relationship: "team_shared", created_by_you: false, visibility: "team" },
    { resource_id: "personal", name: "My created agent", configuration_source: "caipe", catalog_relationship: "global", created_by_you: true, visibility: "global" },
    { resource_id: "legacy-owner", name: "Legacy owner agent", configuration_source: "caipe", catalog_relationship: "owner", created_by_you: true, visibility: "team" },
  ]);
});

it("matches descriptions and still filters results through catalog visibility", async () => {
  const result = await listPlatformResources(request, { kind: "agent", query: "example tasks" }, identity);
  expect(result.resources.map(({ resource_id }) => resource_id)).toEqual(["team-owned"]);
  const hidden = await listPlatformResources(request, { kind: "agent", query: "foreign" }, identity);
  expect(hidden.resources).toEqual([]);
});
