/**
 * @jest-environment node
 */

import { NextRequest } from "next/server";
import { RBAC_COLLECTION_NAMES } from "@/lib/rbac/mongo-collections";

const mockCheckPermission = jest.fn();
const mockCheckOpenFgaTuple = jest.fn();
const mockCheckUniversalRebacRelationship = jest.fn();
const mockReadOpenFgaTuples = jest.fn();
const mockListOpenFgaObjects = jest.fn();
const mockWriteOpenFgaTuples = jest.fn();
const mockDeleteExactOpenFgaTuples = jest.fn();
const mockAuditQuery = jest.fn();
// Phase 3 (spec 2026-05-24-derive-team-from-channel): the Webex
// space onboarding flow no longer calls `ensureTeamClientScope` or
// `selectAgentGatewayActiveTeamScope` — team identity is derived
// from the channel→team mapping at message time, not from a
// per-team Keycloak client scope. Those mocks have been removed
// below.
const mockEnsureWebexBotOboPermissions = jest.fn();
// (See the Phase 3 comment above the removed mockEnsureTeamClientScope declaration.)
const mockCallWebexBotAdmin = jest.fn();
const mockRequireAvailableWebexBotPolicy = jest.fn();

const mockCollections: Record<string, ReturnType<typeof createMockCollection>> = {};

jest.mock("@/lib/rbac/keycloak-authz", () => ({
  checkPermission: (...args: unknown[]) => mockCheckPermission(...args),
}));

jest.mock("@/lib/rbac/openfga", () => ({
  checkOpenFgaTuple: (...args: unknown[]) => mockCheckOpenFgaTuple(...args),
  checkUniversalRebacRelationship: (...args: unknown[]) =>
    mockCheckUniversalRebacRelationship(...args),
  readOpenFgaTuples: (...args: unknown[]) => mockReadOpenFgaTuples(...args),
  listOpenFgaObjects: (...args: unknown[]) => mockListOpenFgaObjects(...args),
  writeOpenFgaTuples: (...args: unknown[]) => mockWriteOpenFgaTuples(...args),
  deleteExactOpenFgaTuples: (...args: unknown[]) => mockDeleteExactOpenFgaTuples(...args),
}));

jest.mock("@/lib/rbac/resource-authz", () => ({
  requireResourcePermission: jest.fn(
    async (
      session: { sub?: string; isServiceAccount?: boolean },
      target: { type: string; id: string; action: string },
      options?: { bypassForOrgAdmin?: boolean }
    ) => {
      const prefix = session?.isServiceAccount === true ? "service_account" : "user";
      const user = `${prefix}:${session?.sub ?? ""}`;
      if (options?.bypassForOrgAdmin) {
        const org = await mockCheckOpenFgaTuple({
          user,
          relation: "can_manage",
          object: "organization:caipe",
        });
        if (org.allowed === true) return;
      }
      const relation = target.action === "manage" ? "can_manage" : `can_${target.action}`;
      const result = await mockCheckOpenFgaTuple({
        user,
        relation,
        object: `${target.type}:${target.id}`,
      });
      if (result.allowed === true) return;
      const error = new Error("You do not have permission to access this resource.") as Error & {
        statusCode: number;
        code: string;
      };
      error.statusCode = 403;
      error.code = `${target.type}#${target.action}`;
      throw error;
    }
  ),
  subjectFromSession: jest.fn((session: { sub?: string; isServiceAccount?: boolean }) => {
    if (!session?.sub) return null;
    return `${session.isServiceAccount === true ? "service_account" : "user"}:${session.sub}`;
  }),
}));

jest.mock("@/lib/rbac/keycloak-admin", () => ({
  ensureWebexBotOboPermissions: (...args: unknown[]) => mockEnsureWebexBotOboPermissions(...args),
  isValidTeamSlug: (slug: string) => /^[a-z0-9][a-z0-9-]*[a-z0-9]$|^[a-z0-9]$/.test(slug),
}));

jest.mock("@/lib/webex-bot-admin", () => ({
  callWebexBotAdmin: (...args: unknown[]) => mockCallWebexBotAdmin(...args),
}));
jest.mock("@/lib/webex-bot-policy", () => ({
  requireAvailableWebexBotPolicy: (...args: unknown[]) =>
    mockRequireAvailableWebexBotPolicy(...args),
}));

jest.mock("@/lib/jwt-validation", () => ({
  validateLocalSkillsJWT: jest.fn(async () => null),
  validateBearerJWT: jest.fn(async () => ({
    sub: "alice-sub",
    email: "alice@example.com",
    name: "Alice Admin",
  })),
}));

jest.mock("@/lib/mongodb", () => ({
  getCollection: jest.fn(async (name: string) => mockCollections[name] ?? createMockCollection([])),
  isMongoDBConfigured: true,
}));

jest.mock("@/lib/audit/reader", () => ({
  getAuditReader: () => ({ query: (...args: unknown[]) => mockAuditQuery(...args) }),
}));

jest.mock("@/lib/rbac/mongo-collections", () => {
  const actual = jest.requireActual("@/lib/rbac/mongo-collections");
  return {
    ...actual,
    getRbacCollection: jest.fn(async (key: keyof typeof actual.RBAC_COLLECTION_NAMES) => {
      const name = actual.RBAC_COLLECTION_NAMES[key];
      return mockCollections[name] ?? createMockCollection([]);
    }),
  };
});

jest.mock("@/lib/config", () => ({
  getConfig: (key: string) => key === "ssoEnabled",
}));

jest.mock("next-auth", () => ({
  getServerSession: jest.fn(),
}));

jest.mock("@/lib/auth-config", () => ({
  authOptions: {},
  isBootstrapAdmin: jest.fn().mockReturnValue(false),
  REQUIRED_ADMIN_GROUP: "",
}));

function matchesFilter(row: Record<string, unknown>, filter: Record<string, unknown>): boolean {
  return Object.entries(filter).every(([key, value]) => {
    if (value && typeof value === "object" && "$ne" in (value as object)) {
      return row[key] !== (value as { $ne: unknown }).$ne;
    }
    if (value && typeof value === "object" && "$in" in (value as object)) {
      return (value as { $in: unknown[] }).$in.includes(row[key]);
    }
    if (value && typeof value === "object" && "$nin" in (value as object)) {
      return !(value as { $nin: unknown[] }).$nin.includes(row[key]);
    }
    if (value && typeof value === "object" && "$exists" in (value as object)) {
      return Object.hasOwn(row, key) === (value as { $exists: boolean }).$exists;
    }
    if (key.includes(".")) {
      const resolved = key.split(".").reduce<unknown>((acc, part) => {
        if (acc && typeof acc === "object") {
          return (acc as Record<string, unknown>)[part];
        }
        return undefined;
      }, row);
      return resolved === value;
    }
    return row[key] === value;
  });
}

function evaluateUpdate(value: unknown, row: Record<string, unknown>): unknown {
  if (value === "$$REMOVE") return undefined;
  if (typeof value === "string" && value.startsWith("$")) return row[value.slice(1)];
  if (!value || typeof value !== "object") return value;
  if ("$literal" in value) return value.$literal;
  if ("$and" in value) return (value.$and as unknown[]).every((argument) => evaluateUpdate(argument, row));
  if ("$eq" in value) {
    const [left, right] = value.$eq as unknown[];
    return evaluateUpdate(left, row) === evaluateUpdate(right, row);
  }
  if ("$cond" in value) {
    const [condition, matched, unmatched] = value.$cond as unknown[];
    return evaluateUpdate(evaluateUpdate(condition, row) ? matched : unmatched, row);
  }
  if ("$ifNull" in value) {
    const [existing, fallback] = value.$ifNull as unknown[];
    return evaluateUpdate(existing, row) ?? evaluateUpdate(fallback, row);
  }
  return value;
}

function createMockCollection(rows: Record<string, unknown>[]) {
  return {
    rows,
    insertOne: jest.fn(async (row: Record<string, unknown>) => {
      rows.push(row);
      return { acknowledged: true };
    }),
    find: jest.fn((filter: Record<string, unknown> = {}, options?: { projection?: Record<string, 0> }) => {
      const matching = rows.filter((row) => matchesFilter(row, filter)).map((row) => {
        const projected = { ...row };
        for (const field of Object.keys(options?.projection ?? {})) delete projected[field];
        return projected;
      });
      return {
        sort: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        toArray: jest.fn().mockResolvedValue(matching),
      };
    }),
    findOne: jest.fn(async (filter: Record<string, unknown>) =>
      rows.find((row) => matchesFilter(row, filter)) ?? null
    ),
    updateOne: jest.fn(
      async (
        filter: Record<string, unknown>,
        update: { $set?: Record<string, unknown>; $setOnInsert?: Record<string, unknown>; $unset?: Record<string, unknown> }
          | { $set: Record<string, unknown> }[],
        options?: { upsert?: boolean }
      ) => {
        const row = rows.find((candidate) => matchesFilter(candidate, filter));
        const target = row ?? { ...filter };
        if (Array.isArray(update)) {
          const patch = Object.entries(update[0].$set).map(([field, value]) => [field, evaluateUpdate(value, target)] as const);
          for (const [field, value] of patch) {
            if (value === undefined) delete target[field];
            else target[field] = value;
          }
        } else {
          Object.assign(target, row ? {} : update.$setOnInsert, update.$set);
          for (const field of Object.keys(update.$unset ?? {})) delete target[field];
        }
        if (!row && options?.upsert) rows.push(target);
        return { matchedCount: row ? 1 : 0, modifiedCount: row ? 1 : 0, upsertedCount: !row && options?.upsert ? 1 : 0 };
      }
    ),
    updateMany: jest.fn(async (filter: Record<string, unknown>, update: { $set?: Record<string, unknown> }) => {
      const matching = rows.filter((candidate) => matchesFilter(candidate, filter));
      for (const row of matching) {
        if (update.$set) Object.assign(row, update.$set);
      }
      return { matchedCount: matching.length, modifiedCount: matching.length };
    }),
    replaceOne: jest.fn(async (filter: Record<string, unknown>, replacement: Record<string, unknown>) => {
      const index = rows.findIndex((candidate) => matchesFilter(candidate, filter));
      if (index >= 0) rows[index] = replacement;
      return { matchedCount: index >= 0 ? 1 : 0 };
    }),
    deleteOne: jest.fn(async (filter: Record<string, unknown>) => {
      const index = rows.findIndex((candidate) => matchesFilter(candidate, filter));
      if (index >= 0) rows.splice(index, 1);
      return { deletedCount: index >= 0 ? 1 : 0 };
    }),
    deleteMany: jest.fn(async (filter: Record<string, unknown>) => {
      const matching = rows.filter((candidate) => matchesFilter(candidate, filter));
      for (const row of matching) rows.splice(rows.indexOf(row), 1);
      return { deletedCount: matching.length };
    }),
  };
}

function request(path: string, init: RequestInit = {}): NextRequest {
  return new NextRequest(new URL(path, "http://localhost:3000"), {
    ...init,
    headers: {
      Authorization: "Bearer test-token",
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
}

const workspaceId = "org-123";
const workspaceAlias = "CAIPE-WEBEX";
const spaceId = "space-abc";
const agentGrant = {
  resource: { type: "agent", id: "incident-agent" },
  actions: ["use"],
};

beforeEach(() => {
  jest.clearAllMocks();
  process.env.OPENFGA_HTTP = "http://openfga:8080";
  process.env.WEBEX_WORKSPACE_ALIAS = workspaceAlias;
  mockRequireAvailableWebexBotPolicy.mockResolvedValue({
    id: "primary",
    name: "Primary",
    available: true,
  });
  Object.keys(mockCollections).forEach((key) => delete mockCollections[key]);
  mockCheckPermission.mockResolvedValue({ allowed: true, reason: "OK" });
  mockAuditQuery.mockResolvedValue([]);
  mockCheckOpenFgaTuple.mockResolvedValue({ allowed: true });
  mockCheckUniversalRebacRelationship.mockResolvedValue({ allowed: true });
  mockReadOpenFgaTuples.mockResolvedValue({ tuples: [], continuationToken: undefined });
  mockListOpenFgaObjects.mockResolvedValue({ objects: [] });
  mockWriteOpenFgaTuples.mockResolvedValue({ enabled: true, writes: 1, deletes: 0 });
  mockDeleteExactOpenFgaTuples.mockResolvedValue({ enabled: true, deletes: 0 });
  // Phase 3 (spec 2026-05-24-derive-team-from-channel): no team
  // client-scope mock to reset — the helper is gone.
  mockEnsureWebexBotOboPermissions.mockResolvedValue(undefined);
  mockCallWebexBotAdmin.mockImplementation(
    async (path: string, options?: { body?: { bot_id?: string; space_id?: string } }) => {
      if (path === "/admin/webex/spaces/inspect") {
        const requestedSpaceId = options?.body?.space_id ?? spaceId;
        const decoded = Buffer.from(requestedSpaceId, "base64").toString("utf8");
        const canonicalSpaceId = decoded.startsWith("ciscospark://us/ROOM/")
          ? decoded.slice("ciscospark://us/ROOM/".length)
          : requestedSpaceId;
        return {
          bot_id: options?.body?.bot_id ?? "primary",
          space_id: canonicalSpaceId,
          space_name:
            canonicalSpaceId === "6f91b070-531a-11f1-926d-6fd3c20dfdc4"
              ? "Grid Test"
              : "Incident Room",
          member_count: 10,
        };
      }
      return { reloaded: "space" };
    },
  );
  mockCollections[RBAC_COLLECTION_NAMES.webexSpaceGrants] = createMockCollection([]);
  mockCollections.platform_config = createMockCollection([
    {
      _id: "platform_settings",
      publication_approval: { require_webex_onboarding_approval: false },
    },
  ]);
});

afterEach(() => {
  delete process.env.OPENFGA_HTTP;
  delete process.env.WEBEX_WORKSPACE_ALIAS;
});

describe("Webex space ReBAC resource APIs", () => {
  it("keeps readable mappings with missing routes visible for repair without borrowing another bot's route", async () => {
    mockCollections[RBAC_COLLECTION_NAMES.webexSpaceTeamMappings] = createMockCollection([
      { bot_id: "primary", webex_workspace_id: workspaceAlias, webex_space_id: spaceId,
        space_name: "Example Room", team_slug: "example-team", active: true },
      { bot_id: "secondary", webex_workspace_id: workspaceAlias, webex_space_id: spaceId,
        space_name: "Other Bot Room", team_slug: "other-team", active: true },
      { bot_id: "primary", webex_workspace_id: workspaceAlias, webex_space_id: "private-space",
        space_name: "Private Room", active: true },
    ]);
    mockCollections[RBAC_COLLECTION_NAMES.webexSpaceAgentRoutes] = createMockCollection([
      { bot_id: "secondary", workspace_id: workspaceAlias, space_id: spaceId,
        agent_id: "other-agent", status: "active" },
    ]);
    mockCheckOpenFgaTuple.mockImplementation(async (tuple: { object: string }) => ({
      allowed: tuple.object === `webex_space:${workspaceAlias}--${spaceId}`,
    }));
    const { GET } = await import("../route");

    const response = await GET(request("/api/admin/webex/spaces?bot_id=primary&health=1"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.spaces).toEqual([
      expect.objectContaining({
        bot_id: "primary", space_id: spaceId, team_slug: "example-team", can_manage: true,
        health: expect.objectContaining({ openfga_reachable: true, warnings_count: 1 }),
      }),
    ]);
    expect(body.data.spaces[0].primary_agent_id).toBeUndefined();
  });

  it("filters the Webex space list to concrete spaces the caller can read or manage", async () => {
    mockCollections[RBAC_COLLECTION_NAMES.webexSpaceTeamMappings] = createMockCollection([
      {
        bot_id: "primary",
        webex_workspace_id: workspaceId,
        webex_space_id: spaceId,
        space_name: "Incident Room",
        active: true,
      },
      {
        bot_id: "primary",
        webex_workspace_id: workspaceId,
        webex_space_id: "space-private",
        space_name: "Private Leadership",
        active: true,
      },
    ]);
    mockCollections[RBAC_COLLECTION_NAMES.webexSpaceAgentRoutes] = createMockCollection([
      {
        bot_id: "primary",
        workspace_id: workspaceAlias,
        space_id: spaceId,
        agent_id: "incident-agent",
        status: "active",
      },
      {
        bot_id: "primary",
        workspace_id: workspaceAlias,
        space_id: "space-private",
        agent_id: "leadership-agent",
        status: "active",
      },
    ]);
    mockCheckOpenFgaTuple.mockImplementation(async (tuple: { relation: string; object: string }) => ({
      allowed:
        tuple.object === `webex_space:${workspaceAlias}--${spaceId}` &&
        (tuple.relation === "can_read" || tuple.relation === "can_manage"),
    }));
    const { GET } = await import("../route");

    const response = await GET(request("/api/admin/webex/spaces?bot_id=primary"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.spaces).toEqual([
      expect.objectContaining({
        space_id: spaceId,
        space_name: "Incident Room",
        can_manage: true,
      }),
    ]);
  });

  it("resolves UUID fallback names from the selected bot without replacing saved names", async () => {
    mockCollections[RBAC_COLLECTION_NAMES.webexSpaceTeamMappings] = createMockCollection([
      {
        bot_id: "primary",
        webex_workspace_id: workspaceId,
        webex_space_id: spaceId,
        space_name: spaceId,
        active: true,
      },
      {
        bot_id: "primary",
        webex_workspace_id: workspaceId,
        webex_space_id: "space-saved",
        space_name: "Saved Display Name",
        active: true,
      },
    ]);
    mockCollections[RBAC_COLLECTION_NAMES.webexSpaceAgentRoutes] = createMockCollection([
      {
        bot_id: "primary",
        workspace_id: workspaceAlias,
        space_id: spaceId,
        agent_id: "incident-agent",
        status: "active",
      },
      {
        bot_id: "primary",
        workspace_id: workspaceAlias,
        space_id: "space-saved",
        agent_id: "saved-agent",
        status: "active",
      },
    ]);
    mockCheckOpenFgaTuple.mockResolvedValue({ allowed: true });
    mockCallWebexBotAdmin.mockResolvedValue({
      spaces: [
        { id: spaceId, name: "Resolved Room Name" },
        { id: "space-saved", name: "Discovered Name" },
      ],
    });
    const { GET } = await import("../route");

    const response = await GET(request("/api/admin/webex/spaces?bot_id=primary"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.spaces).toEqual(expect.arrayContaining([
      expect.objectContaining({ space_id: spaceId, space_name: "Resolved Room Name" }),
      expect.objectContaining({ space_id: "space-saved", space_name: "Saved Display Name" }),
    ]));
    expect(mockCallWebexBotAdmin).toHaveBeenCalledWith(
      "/admin/webex/bots/primary/spaces",
      { query: { limit: 500 } },
    );
  });

  it("scopes a View As space list to the simulated user", async () => {
    mockCollections[RBAC_COLLECTION_NAMES.webexSpaceTeamMappings] = createMockCollection([
      {
        bot_id: "primary",
        webex_workspace_id: workspaceId,
        webex_space_id: spaceId,
        space_name: "Incident Room",
        active: true,
      },
      {
        bot_id: "primary",
        webex_workspace_id: workspaceId,
        webex_space_id: "space-private",
        space_name: "Private Leadership",
        active: true,
      },
    ]);
    mockCollections[RBAC_COLLECTION_NAMES.webexSpaceAgentRoutes] = createMockCollection([
      {
        bot_id: "primary",
        workspace_id: workspaceAlias,
        space_id: spaceId,
        agent_id: "incident-agent",
        status: "active",
      },
      {
        bot_id: "primary",
        workspace_id: workspaceAlias,
        space_id: "space-private",
        agent_id: "leadership-agent",
        status: "active",
      },
    ]);
    mockCheckOpenFgaTuple.mockImplementation(async (tuple: {
      user: string;
      relation: string;
      object: string;
    }) => ({
      allowed:
        (tuple.user === "user:alice-sub" &&
          tuple.relation === "can_manage" &&
          tuple.object === "organization:caipe") ||
        (tuple.user === "user:target-sub" &&
          tuple.relation === "can_read" &&
          tuple.object === `webex_space:${workspaceAlias}--${spaceId}`),
    }));
    const { GET } = await import("../route");

    const response = await GET(
      request(
        "/api/admin/webex/spaces?bot_id=primary&simulate_type=user&simulate_id=target-sub"
      )
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.spaces).toEqual([
      expect.objectContaining({
        space_id: spaceId,
        space_name: "Incident Room",
        can_manage: false,
      }),
    ]);
    expect(mockCheckOpenFgaTuple).toHaveBeenCalledWith({
      user: "user:target-sub",
      relation: "can_read",
      object: `webex_space:${workspaceAlias}--${spaceId}`,
    });
  });

  it("rejects View As space scoping for a non-admin caller", async () => {
    mockCheckOpenFgaTuple.mockResolvedValue({ allowed: false });
    const { GET } = await import("../route");

    const response = await GET(
      request(
        "/api/admin/webex/spaces?bot_id=primary&simulate_type=user&simulate_id=target-sub"
      )
    );

    expect(response.status).toBe(403);
  });

  it("requires team-owned Webex space manage authorization for PUT and does not write tuples", async () => {
    mockCheckOpenFgaTuple.mockResolvedValue({ allowed: false });
    const { PUT } = await import("../[workspaceId]/[spaceId]/resources/route");

    const response = await PUT(
      request(`/api/admin/webex/spaces/${workspaceId}/${spaceId}/resources?bot_id=primary`, {
        method: "PUT",
        body: JSON.stringify({ grants: [agentGrant] }),
      }),
      { params: Promise.resolve({ workspaceId, spaceId }) }
    );

    expect(response.status).toBe(403);
    expect(mockCheckOpenFgaTuple).toHaveBeenCalledWith({
      user: "user:alice-sub",
      relation: "can_manage",
      object: `webex_space:${workspaceAlias}--${spaceId}`,
    });
    expect(mockWriteOpenFgaTuples).not.toHaveBeenCalled();
    expect(mockCollections[RBAC_COLLECTION_NAMES.webexSpaceGrants].updateOne).not.toHaveBeenCalled();
  });

  it("rejects unsupported grant actions with 400", async () => {
    const { PUT } = await import("../[workspaceId]/[spaceId]/resources/route");

    const response = await PUT(
      request(`/api/admin/webex/spaces/${workspaceId}/${spaceId}/resources?bot_id=primary`, {
        method: "PUT",
        body: JSON.stringify({
          grants: [{ resource: { type: "agent", id: "incident-agent" }, actions: ["not-a-real-action"] }],
        }),
      }),
      { params: Promise.resolve({ workspaceId, spaceId }) }
    );

    expect(response.status).toBe(400);
    expect(mockWriteOpenFgaTuples).not.toHaveBeenCalled();
  });

  it("replaces space resource grants and writes bot-scoped OpenFGA tuples with filtered reads", async () => {
    // Not an org admin (organization:caipe denied) so the per-space can_manage
    // check is what authorizes the actor — exercise that path explicitly.
    mockCheckOpenFgaTuple.mockImplementation(async (tuple: { relation: string; object: string }) => ({
      allowed: tuple.object === `webex_space:${workspaceAlias}--${spaceId}`,
    }));
    mockReadOpenFgaTuples.mockResolvedValue({
      tuples: [
        {
          key: {
            user: `webex_space:${workspaceAlias}--${spaceId}`,
            relation: "user",
            object: "agent:stale-agent",
          },
        },
      ],
    });
    const { PUT } = await import("../[workspaceId]/[spaceId]/resources/route");

    const response = await PUT(
      request(`/api/admin/webex/spaces/${workspaceId}/${spaceId}/resources?bot_id=primary`, {
        method: "PUT",
        body: JSON.stringify({ grants: [agentGrant] }),
      }),
      { params: Promise.resolve({ workspaceId, spaceId }) }
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(mockCheckOpenFgaTuple).toHaveBeenCalledWith({
      user: "user:alice-sub",
      relation: "can_manage",
      object: `webex_space:${workspaceAlias}--${spaceId}`,
    });
    expect(body.data.grants).toHaveLength(1);
    expect(mockReadOpenFgaTuples).toHaveBeenCalledWith(
      expect.objectContaining({
        tuple: {
          user: `webex_bot_installation:primary--${workspaceAlias}--${spaceId}`,
          relation: "user",
          object: "agent:",
        },
      })
    );
    expect(mockWriteOpenFgaTuples).toHaveBeenCalledWith({
      writes: expect.arrayContaining([
        {
          user: `webex_bot_installation:primary--${workspaceAlias}--${spaceId}`,
          relation: "user",
          object: "agent:incident-agent",
        },
      ]),
      deletes: [
        {
          user: `webex_bot_installation:primary--${workspaceAlias}--${spaceId}`,
          relation: "user",
          object: "agent:stale-agent",
        },
      ],
    });
  });

  it("requires admin authorization before applying Webex defaults", async () => {
    mockCheckOpenFgaTuple.mockResolvedValue({ allowed: false });
    mockCheckPermission.mockResolvedValue({ allowed: false, reason: "denied" });
    const { POST } = await import("../defaults/route");

    const response = await POST(
      request("/api/admin/webex/spaces/defaults", {
        method: "POST",
        body: JSON.stringify({
          team_slug: "platform-engineering",
          agent_id: "incident-agent",
          create_routes: true,
        }),
      })
    );

    expect(response.status).toBe(403);
    expect(mockCollections[RBAC_COLLECTION_NAMES.webexSpaceGrants].updateOne).not.toHaveBeenCalled();
    expect(mockWriteOpenFgaTuples).not.toHaveBeenCalled();
  });

  it("onboards one Webex space by converging mapping grant route OpenFGA and runtime reload", async () => {
    const rawRoomId = "6f91b070-531a-11f1-926d-6fd3c20dfdc4";
    const publicRoomId =
      "Y2lzY29zcGFyazovL3VzL1JPT00vNmY5MWIwNzAtNTMxYS0xMWYxLTkyNmQtNmZkM2MyMGRmZGM0";
    mockCollections[RBAC_COLLECTION_NAMES.webexSpaceTeamMappings] = createMockCollection([]);
    mockCollections[RBAC_COLLECTION_NAMES.webexSpaceAgentRoutes] = createMockCollection([]);
    mockCollections.teams = createMockCollection([
      {
        _id: "team-1",
        slug: "platform",
        name: "Platform",
        resources: { agents: [] },
      },
    ]);
    mockCollections.dynamic_agents = createMockCollection([
      { _id: "agent-sri-demo-agent", name: "Sri Demo Agent", enabled: true },
    ]);
    const { POST } = await import("../onboard/route");

    const response = await POST(
      request("/api/admin/webex/spaces/onboard", {
        method: "POST",
        body: JSON.stringify({
          workspace_id: "Cisco",
          bot_id: "primary",
          space_id: publicRoomId,
          space_name: "Incident Room",
          team_slug: "platform",
          agent_id: "agent-sri-demo-agent",
        }),
      })
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.summary).toMatchObject({
      spaces_seen: 1,
      mappings_ensured: 1,
      space_grants_ensured: 1,
      routes_ensured: 1,
      team_grant_ensured: true,
    });
    expect(body.data.space).toMatchObject({
      workspace_id: workspaceAlias,
      space_id: rawRoomId,
      webex_room_id: publicRoomId,
      team_slug: "platform",
      agent_id: "agent-sri-demo-agent",
      listen: "mention",
      bot_id: "primary",
    });
    // Phase 3 (spec 2026-05-24-derive-team-from-channel): the Webex
    // space onboarding flow no longer touches Keycloak team scopes,
    // so the `mockEnsureTeamClientScope` and
    // `mockSelectAgentGatewayActiveTeamScope` assertions were
    // removed with their helpers. OBO permissions are still wired up.
    expect(mockEnsureWebexBotOboPermissions).toHaveBeenCalled();
    expect(mockCollections[RBAC_COLLECTION_NAMES.webexSpaceTeamMappings].updateOne).toHaveBeenCalledWith(
      {
        bot_id: "primary",
        webex_workspace_id: workspaceAlias,
        webex_space_id: rawRoomId,
      },
      expect.objectContaining({
        $set: expect.objectContaining({
          space_name: "Grid Test",
          bot_id: "primary",
          team_id: "team-1",
          team_slug: "platform",
          active: true,
        }),
      }),
      { upsert: true }
    );
    expect(mockCollections[RBAC_COLLECTION_NAMES.webexSpaceAgentRoutes].rows).toContainEqual(expect.objectContaining({
      _id: `["primary","${workspaceAlias}","${rawRoomId}"]`,
      bot_id: "primary",
      workspace_id: workspaceAlias,
      space_id: rawRoomId,
      agent_id: "agent-sri-demo-agent",
      users: { enabled: true, listen: "mention" },
      source_type: "manual",
      status: "active",
      feedback_suggestions: false,
    }));
    expect(mockWriteOpenFgaTuples).toHaveBeenCalledWith({
      writes: expect.arrayContaining([
        {
          user: `webex_bot_installation:primary--${workspaceAlias}--${rawRoomId}`,
          relation: "user",
          object: "agent:agent-sri-demo-agent",
        },
        {
          user: "team:platform#member",
          relation: "user",
          object: "agent:agent-sri-demo-agent",
        },
      ]),
      deletes: [],
    });
    expect(mockCallWebexBotAdmin).toHaveBeenCalledWith("/admin/webex/routes/reload", {
      method: "POST",
      body: {
        bot_id: "primary",
        workspace_id: workspaceAlias,
        space_id: rawRoomId,
      },
    });
  });

  it("replaces the existing agent for the same bot and space", async () => {
    mockCollections[RBAC_COLLECTION_NAMES.webexSpaceTeamMappings] = createMockCollection([
      {
        bot_id: "primary",
        webex_workspace_id: workspaceAlias,
        webex_space_id: spaceId,
        space_name: "Operations",
        active: true,
      },
    ]);
    mockCollections[RBAC_COLLECTION_NAMES.webexSpaceAgentRoutes] = createMockCollection([
      {
        bot_id: "primary",
        workspace_id: workspaceAlias,
        space_id: spaceId,
        agent_id: "old-agent",
        enabled: true,
        status: "active",
        updated_at: "2026-01-01T00:00:00.000Z",
      },
    ]);
    mockCollections.teams = createMockCollection([
      { _id: "team-1", slug: "platform", name: "Platform" },
    ]);
    mockCollections.dynamic_agents = createMockCollection([
      { _id: "new-agent", name: "New Agent", enabled: true },
    ]);
    mockReadOpenFgaTuples.mockResolvedValue({
      tuples: [
        {
          key: {
            user: `webex_bot_installation:primary--${workspaceAlias}--${spaceId}`,
            relation: "user",
            object: "agent:old-agent",
          },
        },
      ],
      continuationToken: undefined,
    });
    const { POST } = await import("../defaults/route");

    const response = await POST(
      request("/api/admin/webex/spaces/defaults", {
        method: "POST",
        body: JSON.stringify({
          team_slug: "platform",
          agent_id: "new-agent",
          create_routes: true,
          manual_spaces: [
            { id: spaceId, name: "Operations", bot_id: "primary" },
          ],
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(mockCollections[RBAC_COLLECTION_NAMES.webexSpaceAgentRoutes].rows).toEqual([
      expect.objectContaining({
        _id: `["primary","${workspaceAlias}","${spaceId}"]`,
        bot_id: "primary",
        workspace_id: workspaceAlias,
        space_id: spaceId,
        agent_id: "new-agent",
        status: "active",
      }),
    ]);
    expect(mockWriteOpenFgaTuples).toHaveBeenCalledWith(
      expect.objectContaining({
        writes: expect.arrayContaining([
          {
            user: `webex_bot_installation:primary--${workspaceAlias}--${spaceId}`,
            relation: "user",
            object: "agent:new-agent",
          },
        ]),
        deletes: expect.arrayContaining([
          {
            user: `webex_bot_installation:primary--${workspaceAlias}--${spaceId}`,
            relation: "user",
            object: "agent:old-agent",
          },
        ]),
      }),
    );
  });

  it("rejects invalid manually entered Webex space ids", async () => {
    const { POST } = await import("../defaults/route");

    const response = await POST(
      request("/api/admin/webex/spaces/defaults", {
        method: "POST",
        body: JSON.stringify({
          team_slug: "platform-engineering",
          agent_id: "incident-agent",
          create_routes: true,
          manual_spaces: [{ id: "../bad", name: "Bad Space" }],
        }),
      })
    );

    expect(response.status).toBe(400);
    expect(mockCollections[RBAC_COLLECTION_NAMES.webexSpaceGrants].updateOne).not.toHaveBeenCalled();
    expect(mockWriteOpenFgaTuples).not.toHaveBeenCalled();
  });

  it("applies one selected agent per bot and space", async () => {
    mockCollections[RBAC_COLLECTION_NAMES.webexSpaceTeamMappings] = createMockCollection([
      {
        webex_workspace_id: workspaceAlias,
        webex_space_id: spaceId,
        space_name: "Platform Alerts",
        active: true,
      },
    ]);
    mockCollections.teams = createMockCollection([
      {
        _id: "team-1",
        slug: "platform-engineering",
        name: "Platform Engineering",
        resources: { agents: [] },
      },
    ]);
    mockCollections.dynamic_agents = createMockCollection([
      { _id: "incident-agent", name: "Incident Agent", enabled: true },
    ]);
    mockCollections[RBAC_COLLECTION_NAMES.webexSpaceAgentRoutes] = createMockCollection([
      {
        bot_id: "primary",
        workspace_id: workspaceAlias,
        space_id: "space-config-managed",
        agent_id: "incident-agent",
        enabled: true,
        priority: 25,
        users: { enabled: true, listen: "all" },
        source_type: "config_sync",
        status: "active",
      },
    ]);
    const { POST } = await import("../defaults/route");

    const response = await POST(
      request("/api/admin/webex/spaces/defaults", {
        method: "POST",
        body: JSON.stringify({
          team_slug: "platform-engineering",
          agent_id: "incident-agent",
          create_routes: true,
          manual_spaces: [
            { id: "space-config-managed", name: "Config Managed", bot_id: "primary" },
            { id: "space-new-manual", name: "Manual Escalations", bot_id: "primary" },
          ],
        }),
      })
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.summary).toMatchObject({
      spaces_seen: 2,
      spaces_manual: 2,
      spaces_onboarded: 2,
      spaces_assigned_team: 2,
      space_grants_ensured: 2,
      routes_ensured: 2,
      routes_preserved: 0,
    });
    expect(mockCollections[RBAC_COLLECTION_NAMES.webexSpaceTeamMappings].updateOne).toHaveBeenCalledWith(
      {
        bot_id: "primary",
        webex_workspace_id: workspaceAlias,
        webex_space_id: "space-config-managed",
      },
      expect.objectContaining({
        $set: expect.objectContaining({
          space_name: "Config Managed",
          active: true,
          webex_workspace_id: workspaceAlias,
          webex_space_id: "space-config-managed",
        }),
      }),
      { upsert: true }
    );
    expect(mockCollections[RBAC_COLLECTION_NAMES.webexSpaceAgentRoutes].rows).toEqual(expect.arrayContaining(
      ["space-config-managed", "space-new-manual"].map((id) => expect.objectContaining({
        _id: `["primary","${workspaceAlias}","${id}"]`,
        agent_id: "incident-agent",
        priority: 100,
        users: { enabled: true, listen: "mention" },
        source_type: "manual",
      })),
    ));
    expect(mockWriteOpenFgaTuples).toHaveBeenCalledWith({
      writes: expect.arrayContaining([
        {
          user: `webex_bot_installation:primary--${workspaceAlias}--space-config-managed`,
          relation: "user",
          object: "agent:incident-agent",
        },
        { user: "team:platform-engineering#member", relation: "user", object: "agent:incident-agent" },
      ]),
      deletes: [],
    });
    expect(mockWriteOpenFgaTuples).toHaveBeenCalledWith({
      writes: expect.arrayContaining([
        {
          user: `webex_bot_installation:primary--${workspaceAlias}--space-new-manual`,
          relation: "user",
          object: "agent:incident-agent",
        },
        { user: "team:platform-engineering#member", relation: "user", object: "agent:incident-agent" },
      ]),
      deletes: [],
    });
  });

  describe("route feedback settings", () => {
    const url = `/api/admin/webex/spaces/${workspaceId}/${spaceId}/routes?bot_id=primary`;
    const initialRoute = {
      _id: `["primary","${workspaceAlias}","${spaceId}"]`,
      workspace_id: workspaceAlias,
      space_id: spaceId,
      bot_id: "primary",
      agent_id: "example-agent",
      status: "active",
      enabled: true,
      feedback_suggestions: true,
      channel_instructions: "Use short headings.",
      suggestion_revision: "example-revision",
      applied_suggestion_ids: ["example-suggestion"],
    };
    const context = () => ({ params: Promise.resolve({ workspaceId, spaceId }) });
    let collection: ReturnType<typeof createMockCollection>;

    beforeEach(() => {
      collection = createMockCollection([{ ...initialRoute }]);
      mockCollections[RBAC_COLLECTION_NAMES.webexSpaceAgentRoutes] = collection;
      mockCallWebexBotAdmin.mockResolvedValue({ reloaded: "space" });
    });

    it("changes the opt-in and accepts instructions only from the approval flow", async () => {
      const { PUT } = await import("../[workspaceId]/[spaceId]/routes/route");
      const response = await PUT(request(url, {
        method: "PUT",
        body: JSON.stringify({ routes: [{
          agent_id: initialRoute.agent_id,
          feedback_suggestions: false,
          channel_instructions: "Overwrite the approved instructions.",
        }] }),
      }), context());

      expect(response.status).toBe(200);
      const savedRoute = (await response.json()).data.routes[0];
      expect(savedRoute).toMatchObject({ feedback_suggestions: false, channel_instructions: initialRoute.channel_instructions });
      expect(savedRoute).not.toHaveProperty("applied_suggestion_ids");
      expect(savedRoute.suggestion_revision).not.toBe(initialRoute.suggestion_revision);
      expect(mockCallWebexBotAdmin).toHaveBeenCalledWith("/admin/webex/routes/reload", expect.objectContaining({
        body: { workspace_id: workspaceAlias, space_id: spaceId, bot_id: initialRoute.bot_id },
      }));
    });

    it("validates the opt-in as a boolean", async () => {
      const { PUT } = await import("../[workspaceId]/[spaceId]/routes/route");
      const response = await PUT(request(url, {
        method: "PUT",
        body: JSON.stringify({ routes: [{ agent_id: initialRoute.agent_id, feedback_suggestions: "true" }] }),
      }), context());

      expect(response.status).toBe(400);
      expect(collection.updateOne).not.toHaveBeenCalled();
    });

    it("drops the former agent's opt-in, instructions and receipts when rebinding", async () => {
      const { PUT } = await import("../[workspaceId]/[spaceId]/routes/route");
      const response = await PUT(request(url, {
        method: "PUT",
        body: JSON.stringify({ routes: [{ agent_id: "secondary-agent" }] }),
      }), context());

      expect(response.status).toBe(200);
      expect(collection.rows[0]).toMatchObject({ agent_id: "secondary-agent", feedback_suggestions: false });
      expect(collection.rows[0]).not.toHaveProperty("channel_instructions");
      expect(collection.rows[0]).not.toHaveProperty("applied_suggestion_ids");
      expect(mockCallWebexBotAdmin).toHaveBeenCalledWith("/admin/webex/routes/reload", expect.objectContaining({
        body: { workspace_id: workspaceAlias, space_id: spaceId, bot_id: initialRoute.bot_id },
      }));
    });

    it("restores the previous binding's feedback state after a grant write failure", async () => {
      mockWriteOpenFgaTuples.mockRejectedValueOnce(new Error("OpenFGA unavailable"));
      const { PUT } = await import("../[workspaceId]/[spaceId]/routes/route");
      const response = await PUT(request(url, {
        method: "PUT",
        body: JSON.stringify({ routes: [{ agent_id: "secondary-agent" }] }),
      }), context());

      expect(response.status).toBe(502);
      expect(collection.rows[0]).toMatchObject({
        agent_id: initialRoute.agent_id,
        feedback_suggestions: true,
        channel_instructions: initialRoute.channel_instructions,
        applied_suggestion_ids: initialRoute.applied_suggestion_ids,
      });
    });

    it.each([
      ["rebind", "PUT", { routes: [{ agent_id: "secondary-agent" }] }],
      ["empty update", "PUT", { routes: [] }],
      ["delete", "DELETE", { agent_id: initialRoute.agent_id }],
    ] as const)("rejects a stale %s after a concurrent clear", async (_label, method, body) => {
      const handlers = await import("../[workspaceId]/[spaceId]/routes/route");
      const update = collection.updateOne.getMockImplementation()!;
      collection.updateOne.mockImplementationOnce(async (...args) => {
        const cleared = await handlers.PATCH(request(url, {
          method: "PATCH",
          body: JSON.stringify({
            agent_id: initialRoute.agent_id,
            suggestion_revision: initialRoute.suggestion_revision,
            clear_channel_instructions: true,
          }),
        }), context());
        expect(cleared.status).toBe(200);
        return update(...args);
      });

      expect((await handlers[method](request(url, { method, body: JSON.stringify(body) }), context())).status).toBe(409);
      expect(collection.rows).toHaveLength(1);
      expect(collection.rows[0]).toMatchObject({ agent_id: initialRoute.agent_id, status: "active" });
      expect(collection.rows[0]).not.toHaveProperty("channel_instructions");
      expect(mockWriteOpenFgaTuples).not.toHaveBeenCalled();
    });

    it("leaves a successful clear intact when an earlier same-binding update fails", async () => {
      const { PATCH, PUT } = await import("../[workspaceId]/[spaceId]/routes/route");
      mockWriteOpenFgaTuples.mockImplementationOnce(async () => {
        const cleared = await PATCH(request(url, {
          method: "PATCH",
          body: JSON.stringify({
            agent_id: initialRoute.agent_id,
            suggestion_revision: collection.rows[0].suggestion_revision,
            clear_channel_instructions: true,
          }),
        }), context());
        expect(cleared.status).toBe(200);
        throw new Error("OpenFGA unavailable");
      });

      const updated = await PUT(request(url, {
        method: "PUT", body: JSON.stringify({ routes: [{ agent_id: initialRoute.agent_id }] }),
      }), context());
      expect(updated.status).toBe(502);
      expect(collection.rows[0]).not.toHaveProperty("channel_instructions");
    });

    it.each([
      ["PUT", { routes: [] }],
      ["DELETE", { agent_id: initialRoute.agent_id }],
    ] as const)("does not restore a binding after a newer deletion succeeds during %s", async (method, body) => {
      const handlers = await import("../[workspaceId]/[spaceId]/routes/route");
      mockWriteOpenFgaTuples.mockImplementationOnce(async () => {
        const deleted = await handlers.DELETE(request(url, {
          method: "DELETE", body: JSON.stringify({ agent_id: initialRoute.agent_id }),
        }), context());
        expect(deleted.status).toBe(200);
        throw new Error("OpenFGA unavailable");
      });

      expect((await handlers[method](request(url, { method, body: JSON.stringify(body) }), context())).status).toBe(502);
      expect(collection.rows).toHaveLength(0);
    });

    it("restores an unchanged legacy binding after a failed deletion", async () => {
      collection.rows[0]._id = "example-legacy-route-id";
      mockWriteOpenFgaTuples.mockRejectedValueOnce(new Error("OpenFGA unavailable"));
      const { DELETE } = await import("../[workspaceId]/[spaceId]/routes/route");

      const deleted = await DELETE(request(url, {
        method: "DELETE", body: JSON.stringify({ agent_id: initialRoute.agent_id }),
      }), context());
      expect(deleted.status).toBe(502);
      expect(collection.rows).toEqual([{
        ...initialRoute, _id: "example-legacy-route-id", suggestion_revision: expect.any(String),
      }]);
    });

    it("clears instructions only once for a given revision and retains approval receipts", async () => {
      const { PATCH } = await import("../[workspaceId]/[spaceId]/routes/route");
      const clearRequest = () => request(url, {
        method: "PATCH",
        body: JSON.stringify({
          agent_id: initialRoute.agent_id,
          suggestion_revision: initialRoute.suggestion_revision,
          clear_channel_instructions: true,
        }),
      });

      await expect(PATCH(clearRequest(), context())).resolves.toMatchObject({ status: 200 });
      await expect(PATCH(clearRequest(), context())).resolves.toMatchObject({ status: 409 });
      expect(collection.rows[0]).not.toHaveProperty("channel_instructions");
      expect(collection.rows[0]).toMatchObject({
        feedback_suggestions: true,
        applied_suggestion_ids: initialRoute.applied_suggestion_ids,
      });
      expect(mockCallWebexBotAdmin).toHaveBeenCalledTimes(1);
    });
  });

  it("suppresses stale Webex OpenFGA read runtime errors after live diagnostics succeeds", async () => {
    mockReadOpenFgaTuples.mockResolvedValue({
      tuples: [
        {
          key: {
            user: `webex_space:${workspaceAlias}--${spaceId}`,
            relation: "user",
            object: "agent:incident-agent",
          },
        },
      ],
    });
    mockCollections[RBAC_COLLECTION_NAMES.webexSpaceAgentRoutes] = createMockCollection([
      {
        workspace_id: workspaceAlias,
        space_id: spaceId,
        bot_id: "primary",
        agent_id: "incident-agent",
        enabled: true,
        priority: 100,
        users: { enabled: true, listen: "all" },
        status: "active",
      },
    ]);
    mockAuditQuery.mockResolvedValue([
      {
        component: "webex_bot",
        outcome: "error",
        resource_ref: `webex_space:${workspaceAlias}--${spaceId}`,
        reason_code: "OPENFGA_READ_FAILED",
        message: "400 Client Error: Bad Request",
        ts: "2026-05-19T01:53:59.301557+00:00",
      },
    ]);
    const { GET } = await import("../[workspaceId]/[spaceId]/diagnostics/route");

    const response = await GET(
      request(`/api/admin/webex/spaces/${workspaceId}/${spaceId}/diagnostics?bot_id=primary`),
      { params: Promise.resolve({ workspaceId, spaceId }) }
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.openfga).toMatchObject({ reachable: true, tuple_count: 1 });
    expect(body.data.last_runtime_error).toBeNull();
  });
});
