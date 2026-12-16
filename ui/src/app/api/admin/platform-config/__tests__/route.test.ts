/**
 * @jest-environment node
 */

import { NextRequest } from "next/server";

const mockWithAuth = jest.fn();
const mockRequireAdmin = jest.fn();
const mockRequireResourcePermission = jest.fn();
const mockGetCollection = jest.fn();
const mockWriteOpenFgaTuples = jest.fn();

jest.mock("@/lib/api-middleware", () => {
  class ApiError extends Error {
    constructor(
      message: string,
      public statusCode = 500,
      public code?: string,
    ) {
      super(message);
    }
  }
  return {
    ApiError,
    successResponse: (data: unknown) => Response.json({ success: true, data }),
    withAuth: (...args: unknown[]) => mockWithAuth(...args),
    // Plain passthrough — pre-existing tests assert via `.rejects.toThrow`,
    // and the new ack-rejection test catches the error explicitly below.
    withErrorHandler:
      <T,>(handler: (request: NextRequest) => Promise<T>) =>
      (request: NextRequest) =>
        handler(request),
    requireAdmin: (...args: unknown[]) => mockRequireAdmin(...args),
    requireRbacPermission: (...args: unknown[]) => mockRequireAdmin(...args),
  };
});

jest.mock("@/lib/rbac/resource-authz", () => ({
  requireResourcePermission: (...args: unknown[]) => mockRequireResourcePermission(...args),
}));

jest.mock("@/lib/mongodb", () => ({
  getCollection: (...args: unknown[]) => mockGetCollection(...args),
}));

jest.mock("@/lib/rbac/openfga", () => ({
  writeOpenFgaTuples: (...args: unknown[]) => mockWriteOpenFgaTuples(...args),
}));

function request(path: string, init?: RequestInit): NextRequest {
  return new NextRequest(new URL(path, "http://localhost:3000"), init);
}

const originalAllowedRepositories = process.env.RELEASE_NOTES_ALLOWED_REPOSITORIES;
afterEach(() => {
  if (originalAllowedRepositories === undefined) delete process.env.RELEASE_NOTES_ALLOWED_REPOSITORIES;
  else process.env.RELEASE_NOTES_ALLOWED_REPOSITORIES = originalAllowedRepositories;
});

describe("admin platform-config route", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.replaceProperty(process, "env", { ...process.env, PLATFORM_CONFIG_CACHE_TTL_MS: "0" });
    process.env.RELEASE_NOTES_ALLOWED_REPOSITORIES = "https://github.com/example/repository";
    delete process.env.DEFAULT_AGENT_ID;
    mockWithAuth.mockImplementation((_request, handler) =>
      handler(_request, { email: "admin@example.com" }, { sub: "admin-sub", role: "admin" }),
    );
    mockGetCollection.mockResolvedValue({
      findOne: jest.fn().mockResolvedValue({
        _id: "platform_settings",
        default_agent_id: "agent-default",
        release_notes: {
          enabled: true,
        },
      }),
      updateOne: jest.fn().mockResolvedValue({ acknowledged: true }),
    });
    mockRequireAdmin.mockResolvedValue(undefined);
    mockRequireResourcePermission.mockResolvedValue(undefined);
    mockWriteOpenFgaTuples.mockResolvedValue({ enabled: true, writes: 1, deletes: 0 });
  });

  it("defaults to off and saves the selected event and display default", async () => {
    const { GET, PATCH } = await import("../route");
    const col = { findOne: jest.fn().mockResolvedValue({}), updateOne: jest.fn().mockResolvedValue({ acknowledged: true }) };
    mockGetCollection.mockResolvedValue(col);
    expect((await (await GET(request("/api/admin/platform-config"))).json()).data).toMatchObject({ seasonal_theme: "off", seasonal_theme_default_on: false, seasonal_snow_style: "snowflakes" });
    const response = await PATCH(request("/api/admin/platform-config", { method: "PATCH", body: JSON.stringify({ seasonal_theme: "holidays", seasonal_theme_default_on: true }) }));
    expect((await response.json()).data).toMatchObject({ seasonal_theme: "holidays", seasonal_theme_default_on: true });
    expect(col.updateOne.mock.calls[0][1].$set).toEqual({ seasonal_theme: "holidays", seasonal_theme_default_on: true, updated_by: "admin@example.com", updated_at: expect.any(Date), bff_cache_revision: expect.any(String) });
  });

  it("saves a supported snow style without modifying the event or user default", async () => {
    const { GET, PATCH } = await import("../route");
    const col = {
      findOne: jest.fn().mockResolvedValue({ seasonal_snow_style: "light" }),
      updateOne: jest.fn().mockResolvedValue({ acknowledged: true }),
    };
    mockGetCollection.mockResolvedValue(col);
    const response = await PATCH(request("/api/admin/platform-config", {
      method: "PATCH",
      body: JSON.stringify({ seasonal_snow_style: "light" }),
    }));
    expect((await response.json()).data).toEqual({ seasonal_snow_style: "light" });
    expect(col.updateOne.mock.calls[0][1].$set).toEqual({
      seasonal_snow_style: "light", updated_by: "admin@example.com", updated_at: expect.any(Date), bff_cache_revision: expect.any(String),
    });
    expect((await (await GET(request("/api/admin/platform-config"))).json()).data.seasonal_snow_style).toBe("light");
  });

  it("rejects an unsupported snow style before writing", async () => {
    const { PATCH } = await import("../route");
    await expect(PATCH(request("/api/admin/platform-config", {
      method: "PATCH",
      body: JSON.stringify({ seasonal_snow_style: { $ne: "light" } }),
    }))).rejects.toMatchObject({ statusCode: 400 });
    expect(mockGetCollection).not.toHaveBeenCalled();
  });

  it("serves the configured snow style to the shell and hides a retired theme", async () => {
    const { GET } = await import("@/app/api/platform/features/route");
    const col = { findOne: jest.fn()
      .mockResolvedValueOnce({ seasonal_theme: "holidays", seasonal_theme_default_on: true, seasonal_snow_style: "light" })
      .mockResolvedValueOnce({ seasonal_theme: "halloween", seasonal_theme_default_on: true }) };
    mockGetCollection.mockResolvedValue(col);
    const read = async () => (await (await GET(request("/api/platform/features"))).json()).data;
    expect(await read()).toMatchObject({ seasonal_theme: "holidays", seasonal_theme_default_on: true, seasonal_snow_style: "light" });
    expect(await read()).toMatchObject({ seasonal_theme: "off", seasonal_theme_default_on: false, seasonal_snow_style: "snowflakes" });
    expect(col.findOne).toHaveBeenCalledWith({ _id: "platform_settings" });
  });

  it.each(["automatic", "christmas", "celebration", "halloween", "tropical"])("rejects unsupported seasonal event %s", async (seasonal_theme) => {
    const { PATCH } = await import("../route");
    await expect(PATCH(request("/api/admin/platform-config", { method: "PATCH", body: JSON.stringify({ seasonal_theme }) }))).rejects.toMatchObject({ statusCode: 400 });
    expect(mockGetCollection).not.toHaveBeenCalled();
  });

  afterEach(() => jest.restoreAllMocks());

  it("changes the runtime switch without overwriting selected tours", async () => {
    const { GET, PATCH } = await import("../route");
    const col = { updateOne: jest.fn().mockResolvedValue({ acknowledged: true }), findOne: jest.fn().mockResolvedValue({ caipe_tour: { enabled: false, enabled_tours: ["chat"] } }) };
    mockGetCollection.mockResolvedValue(col);
    const response = await PATCH(request("/api/admin/platform-config", { method: "PATCH", body: JSON.stringify({ caipe_tour: { enabled: false } }) }));
    expect((await response.json()).data.caipe_tour).toEqual({ enabled: false });
    expect(col.updateOne.mock.calls[0][1].$set).toEqual({ "caipe_tour.enabled": false, updated_at: expect.any(Date), updated_by: "admin@example.com", bff_cache_revision: expect.any(String) });
    expect((await (await GET(request("/api/admin/platform-config"))).json()).data.caipe_tour).toEqual({ enabled: false, enabled_tours: ["chat"] });
  });

  describe("CAIPE helper", () => {
    const savedEnv = process.env;
    beforeEach(() => {
      process.env = {
        ...savedEnv,
        CAIPE_PLATFORM_MCP_ENABLED: "true",
        CAIPE_PLATFORM_MCP_OAUTH_ENABLED: "true",
        CAIPE_UNSAFE_RBAC_BYPASS: "false",
        NEXTAUTH_URL: "https://example.test",
        OIDC_ISSUER: "https://id.example.test/realms/example",
      };
    });
    afterEach(() => { process.env = savedEnv; });

    function patch(enabled: unknown) {
      return request("/api/admin/platform-config", {
        method: "PATCH",
        body: JSON.stringify({ platform_helper_enabled: enabled }),
      });
    }

    it("saves the helper switch independently of the deployment's external OAuth", async () => {
      const { GET, PATCH } = await import("../route");
      const doc: Record<string, unknown> = {};
      const col = {
        findOne: jest.fn(async () => doc),
        updateOne: jest.fn(async (_filter, { $set }) => Object.assign(doc, $set)),
      };
      mockGetCollection.mockResolvedValue(col);
      const read = async () => (await (await GET(request("/api/admin/platform-config?refresh=true"))).json()).data;
      expect(await read()).toMatchObject({
        platform_helper_available: true, platform_helper_enabled: true, platform_mcp_external_available: true,
      });
      expect((await (await PATCH(patch(false))).json()).data).toEqual({ platform_helper_enabled: false });
      expect(col.updateOne.mock.calls[0][1].$set).toEqual({
        platform_helper_enabled: false, updated_at: expect.any(Date), updated_by: "admin@example.com", bff_cache_revision: expect.any(String),
      });
      expect(await read()).toMatchObject({ platform_helper_enabled: false, platform_mcp_external_available: true });
      expect((await (await PATCH(patch(true))).json()).data).toEqual({ platform_helper_enabled: true });
      expect(await read()).toMatchObject({ platform_helper_enabled: true });
    });

    it("denies non-admin writes without touching configuration", async () => {
      const { PATCH } = await import("../route");
      mockRequireAdmin.mockRejectedValueOnce(new Error("admin required"));
      await expect(PATCH(patch(false))).rejects.toThrow("admin required");
      expect(mockRequireAdmin).toHaveBeenCalledWith(expect.anything(), "admin_ui", "admin");
      expect(mockGetCollection).not.toHaveBeenCalled();
    });

    it("rejects invalid values and cannot enable the helper on an unconfigured deployment", async () => {
      const { GET, PATCH } = await import("../route");
      await expect(PATCH(patch("true"))).rejects.toMatchObject({ statusCode: 400 });
      process.env.CAIPE_PLATFORM_MCP_ENABLED = "false";
      await expect(PATCH(patch(true))).rejects.toMatchObject({ statusCode: 409 });
      expect(mockGetCollection).not.toHaveBeenCalled();
      expect((await (await GET(request("/api/admin/platform-config?refresh=true"))).json()).data).toMatchObject({
        platform_helper_available: false, platform_helper_enabled: false, platform_mcp_external_available: false,
      });
    });

    it("defaults to 90 days and persists retention without exposing or changing a legacy collection setting", async () => {
      const { GET, PATCH } = await import("../route");
      const { getPlatformHelperRetentionDays } = await import("@/lib/platform-mcp/helper-settings.server");
      const legacy = { id: "example-collection", created_at: "2026-01-01T00:00:00.000Z" };
      const doc: Record<string, unknown> = { platform_helper_knowledge: legacy };
      const updateOne = jest.fn(async (_filter, { $set }) => Object.assign(doc, $set));
      mockGetCollection.mockResolvedValue({ findOne: async () => doc, updateOne });
      const read = async () => (await (await GET(request("/api/admin/platform-config?refresh=true"))).json()).data;
      const defaults = await read();
      expect(defaults.platform_helper_retention_days).toBe(90);
      expect(defaults).not.toHaveProperty("platform_helper_collection_id");
      expect(defaults).not.toHaveProperty("platform_helper_knowledge");
      await expect(getPlatformHelperRetentionDays()).resolves.toBe(90);
      const response = await PATCH(request("/api/admin/platform-config", {
        method: "PATCH", body: JSON.stringify({ platform_helper_retention_days: 120 }),
      }));
      expect((await response.json()).data).toEqual({ platform_helper_retention_days: 120 });
      expect(updateOne.mock.calls[0][1].$set).toEqual({
        platform_helper_retention_days: 120, updated_at: expect.any(Date), updated_by: "admin@example.com", bff_cache_revision: expect.any(String),
      });
      expect(doc.platform_helper_knowledge).toEqual(legacy);
      expect((await read()).platform_helper_retention_days).toBe(120);
      await expect(getPlatformHelperRetentionDays()).resolves.toBe(120);
    });

    it.each([0, -1, 1.5, "90", null, Number.MAX_SAFE_INTEGER + 1])("rejects an invalid retention period: %p", async days => {
      const { PATCH } = await import("../route");
      await expect(PATCH(request("/api/admin/platform-config", {
        method: "PATCH", body: JSON.stringify({ platform_helper_retention_days: days }),
      }))).rejects.toMatchObject({ statusCode: 400 });
      expect(mockGetCollection).not.toHaveBeenCalled();
    });

  });

  it("saves an explicit empty tour selection without touching other config", async () => {
    const { PATCH } = await import("../route");
    const col = { updateOne: jest.fn().mockResolvedValue({ acknowledged: true }) };
    mockGetCollection.mockResolvedValue(col);
    const response = await PATCH(request("/api/admin/platform-config", { method: "PATCH", body: JSON.stringify({ caipe_tour: { enabled_tours: [] } }) }));
    expect((await response.json()).data.caipe_tour.enabled_tours).toEqual([]);
    expect(col.updateOne).toHaveBeenCalledWith({ _id: "platform_settings" }, { $set: { "caipe_tour.enabled_tours": [], updated_at: expect.any(Date), updated_by: "admin@example.com", bff_cache_revision: expect.any(String) } }, { upsert: true });
  });

  it.each([null, {}, { enabled: "false" }, { enabled_tours: ["unknown"] }, { enabled_tours: ["__proto__"] }])("rejects an invalid tour policy: %p", async (policy) => {
    const { PATCH } = await import("../route");
    await expect(PATCH(request("/api/admin/platform-config", { method: "PATCH", body: JSON.stringify({ caipe_tour: policy }) }))).rejects.toMatchObject({ statusCode: 400 });
    expect(mockGetCollection).not.toHaveBeenCalled();
  });

  it("requires admin permission before changing tour availability", async () => {
    mockRequireAdmin.mockRejectedValueOnce(new Error("admin required"));
    const { PATCH } = await import("../route");
    await expect(PATCH(request("/api/admin/platform-config", { method: "PATCH", body: JSON.stringify({ caipe_tour: { enabled_tours: [] } }) }))).rejects.toThrow("admin required");
    expect(mockGetCollection).not.toHaveBeenCalled();
  });

  it("requires system_config read access before returning platform config", async () => {
    const { GET } = await import("../route");

    const response = await GET(request("/api/admin/platform-config"));

    expect(response.status).toBe(200);
    expect(mockRequireResourcePermission).toHaveBeenCalledWith(
      { sub: "admin-sub", role: "admin" },
      { type: "system_config", id: "platform_settings", action: "read" },
    );
  });

  it("does not read platform config when system_config read is denied", async () => {
    mockRequireResourcePermission.mockRejectedValue(new Error("no read"));
    const { GET } = await import("../route");

    await expect(GET(request("/api/admin/platform-config"))).rejects.toThrow("no read");

    expect(mockGetCollection).not.toHaveBeenCalled();
  });

  it("enforces current read permission and invalidates the cached response after a write", async () => {
    process.env.PLATFORM_CONFIG_CACHE_TTL_MS = "10000";
    delete process.env.CAIPE_CACHE_REDIS_URL;
    let document = { schedule_editor_agent_id: "primary", bff_cache_revision: "initial" };
    const findOne = jest.fn(async () => document);
    const updateOne = jest.fn(async (_filter, update) => { document = { ...document, ...update.$set }; });
    mockGetCollection.mockResolvedValue({ findOne, updateOne });
    const { GET, PATCH } = await import("../route");
    const path = "/api/admin/platform-config";

    const first = await GET(request(path));
    expect(first.headers.get("x-caipe-cache")).toBe("miss");
    expect((await first.json()).data.schedule_editor_agent_id).toBe("primary");
    expect((await GET(request(path))).headers.get("x-caipe-cache")).toBe("hit");
    expect(findOne).toHaveBeenCalledTimes(3);

    mockRequireResourcePermission.mockRejectedValueOnce(new Error("access revoked"));
    await expect(GET(request(path))).rejects.toThrow("access revoked");
    expect(findOne).toHaveBeenCalledTimes(3);

    await PATCH(request(path, { method: "PATCH", body: JSON.stringify({ schedule_editor_agent_id: "secondary" }) }));
    const after = await GET(request(path));
    expect(after.headers.get("x-caipe-cache")).toBe("miss");
    expect((await after.json()).data.schedule_editor_agent_id).toBe("secondary");
  });

  it("keeps deployment-specific defaults isolated for the same Mongo revision", async () => {
    process.env.PLATFORM_CONFIG_CACHE_TTL_MS = "10000";
    delete process.env.CAIPE_CACHE_REDIS_URL;
    mockGetCollection.mockResolvedValue({ findOne: async () => ({ bff_cache_revision: "stable" }) });
    const { GET } = await import("../route");
    const read = () => GET(request("/api/admin/platform-config"));

    process.env.CAIPE_PLATFORM_MCP_ENABLED = "false";
    process.env.DEFAULT_AGENT_ID = "primary";
    expect((await (await read()).json()).data.default_agent_id).toBe("primary");

    process.env.DEFAULT_AGENT_ID = "secondary";
    const second = await read();
    expect(second.headers.get("x-caipe-cache")).toBe("miss");
    expect((await second.json()).data.default_agent_id).toBe("secondary");

    process.env.CAIPE_PLATFORM_MCP_ENABLED = "true";
    process.env.NEXTAUTH_URL = "https://platform.example.test";
    const helper = await read();
    expect(helper.headers.get("x-caipe-cache")).toBe("miss");
    expect((await helper.json()).data.platform_helper_available).toBe(true);
  });

  it("returns the env fallback when no DB default agent is configured", async () => {
    process.env.DEFAULT_AGENT_ID = "agent-env-default";
    mockGetCollection.mockResolvedValue({
      findOne: jest.fn().mockResolvedValue(null),
      updateOne: jest.fn(),
    });
    const { GET } = await import("../route");

    const response = await GET(request("/api/admin/platform-config"));
    const body = await response.json();

    expect(body).toMatchObject({
      success: true,
      data: { default_agent_id: "agent-env-default", source: "env" },
    });

    delete process.env.DEFAULT_AGENT_ID;
  });

  it("returns release notes notification config with platform settings", async () => {
    const { GET } = await import("../route");

    const response = await GET(request("/api/admin/platform-config"));
    const body = await response.json();

    expect(body.data.release_notes).toMatchObject({
      enabled: true,
      repository_url: null,
      previous_commit: null,
      latest_commit: null,
    });
  });

  it("requires admin and system_config manage access before updating platform config", async () => {
    const { PATCH } = await import("../route");

    const response = await PATCH(
      request("/api/admin/platform-config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          default_agent_id: "agent-next",
          acknowledge_public_access: true,
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(mockRequireAdmin).toHaveBeenCalledWith(
      { sub: "admin-sub", role: "admin" },
      "admin_ui",
      "admin",
    );
    expect(mockRequireResourcePermission).toHaveBeenCalledWith(
      { sub: "admin-sub", role: "admin" },
      { type: "system_config", id: "platform_settings", action: "admin" },
    );
  });

  it("grants all authenticated users access to the configured default dynamic agent", async () => {
    const collection = {
      findOne: jest.fn().mockResolvedValue({ _id: "platform_settings", default_agent_id: "agent-old" }),
      updateOne: jest.fn().mockResolvedValue({ acknowledged: true }),
    };
    mockGetCollection.mockResolvedValue(collection);
    const { PATCH } = await import("../route");

    const response = await PATCH(
      request("/api/admin/platform-config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          default_agent_id: "agent-next",
          acknowledge_public_access: true,
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(mockWriteOpenFgaTuples).toHaveBeenCalledWith({
      writes: [{ user: "user:*", relation: "user", object: "agent:agent-next" }],
      deletes: [{ user: "user:*", relation: "user", object: "agent:agent-old" }],
    });
  });

  it("rejects setting a new default agent without acknowledge_public_access", async () => {
    const collection = {
      findOne: jest.fn().mockResolvedValue({ _id: "platform_settings", default_agent_id: "agent-old" }),
      updateOne: jest.fn().mockResolvedValue({ acknowledged: true }),
    };
    mockGetCollection.mockResolvedValue(collection);
    const { PATCH } = await import("../route");

    const call = PATCH(
      request("/api/admin/platform-config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ default_agent_id: "agent-next" }),
      }),
    );

    await expect(call).rejects.toThrow(
      /Setting a platform default agent makes it available to all signed-in users/,
    );
    await expect(call).rejects.toMatchObject({ code: "PUBLIC_ACCESS_NOT_ACKNOWLEDGED" });
    expect(mockWriteOpenFgaTuples).not.toHaveBeenCalled();
    expect(collection.updateOne).not.toHaveBeenCalled();
  });

  it("does not require acknowledge_public_access when the default agent is unchanged", async () => {
    const collection = {
      findOne: jest.fn().mockResolvedValue({ _id: "platform_settings", default_agent_id: "agent-same" }),
      updateOne: jest.fn().mockResolvedValue({ acknowledged: true }),
    };
    mockGetCollection.mockResolvedValue(collection);
    const infoSpy = jest.spyOn(console, "info").mockImplementation(() => {});
    try {
      const { PATCH } = await import("../route");

      const response = await PATCH(
        request("/api/admin/platform-config", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          // No acknowledge_public_access — must still pass because the
          // default isn't actually changing.
          body: JSON.stringify({ default_agent_id: "agent-same" }),
        }),
      );

      expect(response.status).toBe(200);
      // And no AUDIT line should be emitted when previous === next.
      expect(infoSpy).not.toHaveBeenCalledWith(
        "[AUDIT] platform_default_agent_changed",
        expect.anything(),
      );
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("emits an [AUDIT] line when the platform default agent changes", async () => {
    const collection = {
      findOne: jest.fn().mockResolvedValue({ _id: "platform_settings", default_agent_id: "agent-old" }),
      updateOne: jest.fn().mockResolvedValue({ acknowledged: true }),
    };
    mockGetCollection.mockResolvedValue(collection);
    const infoSpy = jest.spyOn(console, "info").mockImplementation(() => {});
    try {
      const { PATCH } = await import("../route");
      const response = await PATCH(
        request("/api/admin/platform-config", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            default_agent_id: "agent-next",
            acknowledge_public_access: true,
          }),
        }),
      );
      expect(response.status).toBe(200);
      expect(infoSpy).toHaveBeenCalledWith(
        "[AUDIT] platform_default_agent_changed",
        expect.stringContaining('"actor":"admin@example.com"'),
      );
      expect(infoSpy).toHaveBeenCalledWith(
        "[AUDIT] platform_default_agent_changed",
        expect.stringContaining('"previous":"agent-old"'),
      );
      expect(infoSpy).toHaveBeenCalledWith(
        "[AUDIT] platform_default_agent_changed",
        expect.stringContaining('"next":"agent-next"'),
      );
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("revokes the previous all-users default-agent grant when clearing the default", async () => {
    const collection = {
      findOne: jest.fn().mockResolvedValue({ _id: "platform_settings", default_agent_id: "agent-old" }),
      updateOne: jest.fn().mockResolvedValue({ acknowledged: true }),
    };
    mockGetCollection.mockResolvedValue(collection);
    const { PATCH } = await import("../route");

    const response = await PATCH(
      request("/api/admin/platform-config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ default_agent_id: null }),
      }),
    );

    expect(response.status).toBe(200);
    expect(mockWriteOpenFgaTuples).toHaveBeenCalledWith({
      writes: [],
      deletes: [{ user: "user:*", relation: "user", object: "agent:agent-old" }],
    });
  });

  it("updates release notes config without clearing default agent", async () => {
    const collection = {
      findOne: jest.fn().mockResolvedValue(null),
      updateOne: jest.fn().mockResolvedValue({ acknowledged: true }),
    };
    mockGetCollection.mockResolvedValue(collection);
    const { PATCH } = await import("../route");

    const response = await PATCH(
      request("/api/admin/platform-config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          release_notes: {
            enabled: false,
          },
        }),
      }),
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(collection.updateOne).toHaveBeenCalledWith(
      { _id: "platform_settings" },
      expect.objectContaining({
        $set: expect.objectContaining({
          'release_notes.enabled': false,
        }),
      }),
      { upsert: true },
    );
    expect(collection.updateOne.mock.calls[0][1].$set).not.toHaveProperty("default_agent_id");
    expect(body.data.release_notes).toMatchObject({ enabled: false });
    expect(collection.updateOne.mock.calls[0][1].$set).not.toHaveProperty('release_notes');
    expect(collection.updateOne.mock.calls[0][1].$set).not.toHaveProperty('release_notes.repository_url');
  });

  it("persists a GitHub commit range for release notes", async () => {
    const collection = {
      findOne: jest.fn().mockResolvedValue(null),
      updateOne: jest.fn().mockResolvedValue({ acknowledged: true }),
    };
    mockGetCollection.mockResolvedValue(collection);
    const { PATCH } = await import("../route");

    const response = await PATCH(
      request("/api/admin/platform-config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          release_notes: {
            enabled: true,
            repository_url: "https://github.com/example/repository",
            previous_commit: "1111111",
            latest_commit: "2222222",
          },
        }),
      }),
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.release_notes).toMatchObject({
      enabled: true,
      repository_url: "https://github.com/example/repository",
      previous_commit: "1111111",
      latest_commit: "2222222",
    });
  });

  it("rejects an incomplete release notes commit range", async () => {
    const { PATCH } = await import("../route");

    await expect(
      PATCH(
        request("/api/admin/platform-config", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            release_notes: { previous_commit: "1111111" },
          }),
        }),
      ),
    ).rejects.toMatchObject({ code: "INCOMPLETE_RELEASE_NOTES_COMPARE" });
  });

  it("rejects unapproved repositories before DB access even if the caller supplies an allowlist", async () => {
    const { PATCH } = await import("../route");
    await expect(PATCH(request("/api/admin/platform-config", {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        release_notes_allowed_repositories: ["https://github.com/example/unapproved"],
        release_notes: { repository_url: "https://github.com/example/unapproved", previous_commit: "1111111", latest_commit: "2222222" },
      }),
    }))).rejects.toMatchObject({ code: "RELEASE_NOTES_REPOSITORY_NOT_ALLOWED" });
    expect(mockGetCollection).not.toHaveBeenCalled();
  });

  it("returns deployment-approved choices for the repository selector", async () => {
    const { GET } = await import("../route");
    const response = await GET(request("/api/admin/platform-config?repositories=test"));
    expect((await response.json()).data.release_notes_allowed_repositories).toEqual([
      "https://github.com/example/repository",
    ]);
  });

  it("canonicalizes an approved fork URL and permits clearing a stale range", async () => {
    const collection = { updateOne: jest.fn().mockResolvedValue({ acknowledged: true }) };
    mockGetCollection.mockResolvedValue(collection);
    const { PATCH } = await import("../route");
    const save = (repository: string | null, ref: string | null) => PATCH(request("/api/admin/platform-config", {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ release_notes: { repository_url: repository, previous_commit: ref, latest_commit: ref } }),
    }));
    await save("https://github.com/EXAMPLE/repository.git", "primary");
    expect(collection.updateOne.mock.calls[0][1].$set['release_notes.repository_url']).toBe("https://github.com/example/repository");
    process.env.RELEASE_NOTES_ALLOWED_REPOSITORIES = "";
    await save(null, null);
    expect(collection.updateOne.mock.calls[1][1].$set['release_notes.repository_url']).toBeNull();
  });

  it("updates only the range without resetting a disabled announcement toggle", async () => {
    const collection = { findOne: jest.fn(), updateOne: jest.fn().mockResolvedValue({ acknowledged: true }) };
    mockGetCollection.mockResolvedValue(collection);
    const { PATCH } = await import("../route");
    await PATCH(request("/api/admin/platform-config", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ release_notes: {
      repository_url: "https://github.com/example/repository", previous_commit: "release/primary", latest_commit: "v2.0.0",
    } }) }));
    const update = collection.updateOne.mock.calls[0][1].$set;
    expect(update).toMatchObject({ 'release_notes.previous_commit': 'release/primary', 'release_notes.latest_commit': 'v2.0.0' });
    expect(update).not.toHaveProperty('release_notes.enabled');
    expect(update).not.toHaveProperty('release_notes');
  });

  it("checks coarse admin before system_config manage on updates", async () => {
    mockRequireAdmin.mockRejectedValue(new Error("not admin"));
    const { PATCH } = await import("../route");

    await expect(
      PATCH(
        request("/api/admin/platform-config", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            default_agent_id: "agent-next",
            acknowledge_public_access: true,
          }),
        }),
      ),
    ).rejects.toThrow("not admin");

    expect(mockRequireResourcePermission).not.toHaveBeenCalled();
    expect(mockGetCollection).not.toHaveBeenCalled();
  });

  it("does not update platform config when system_config manage is denied", async () => {
    mockRequireResourcePermission.mockRejectedValue(new Error("no manage"));
    const { PATCH } = await import("../route");

    await expect(
      PATCH(
        request("/api/admin/platform-config", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            default_agent_id: "agent-next",
            acknowledge_public_access: true,
          }),
        }),
      ),
    ).rejects.toThrow("no manage");

    expect(mockGetCollection).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------
  // Connector discovery cache TTLs
  //
  // Slack and Webex keep independent snapshots and settings.
  // ---------------------------------------------------------------------

  it("returns separate Slack and Webex TTLs from Mongo", async () => {
    mockGetCollection.mockResolvedValue({
      findOne: jest.fn().mockResolvedValue({
        _id: "platform_settings",
        slack_discovery_cache_ttl_minutes: 30,
        webex_discovery_cache_ttl_minutes: 90,
      }),
      updateOne: jest.fn(),
    });
    const { GET } = await import("../route");

    const body = await (await GET(request("/api/admin/platform-config"))).json();

    expect(body.data.slack_discovery_cache_ttl_minutes).toBe(30);
    expect(body.data.webex_discovery_cache_ttl_minutes).toBe(90);
  });

  it("defaults each connector TTL to 60 when nothing is configured", async () => {
    mockGetCollection.mockResolvedValue({
      findOne: jest.fn().mockResolvedValue(null),
      updateOne: jest.fn(),
    });
    const { GET } = await import("../route");

    const body = await (await GET(request("/api/admin/platform-config"))).json();

    expect(body.data.slack_discovery_cache_ttl_minutes).toBe(60);
    expect(body.data.webex_discovery_cache_ttl_minutes).toBe(60);
  });

  it.each([
    "slack_discovery_cache_ttl_minutes",
    "webex_discovery_cache_ttl_minutes",
  ] as const)("persists %s without changing the other connector", async (field) => {
    const updateOne = jest.fn().mockResolvedValue({ acknowledged: true });
    mockGetCollection.mockResolvedValue({
      findOne: jest.fn().mockResolvedValue({ _id: "platform_settings" }),
      updateOne,
    });
    const { PATCH } = await import("../route");

    const response = await PATCH(
      request("/api/admin/platform-config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [field]: 30 }),
      }),
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data[field]).toBe(30);
    expect(updateOne).toHaveBeenCalledWith(
      { _id: "platform_settings" },
      expect.objectContaining({
        $set: expect.objectContaining({ [field]: 30 }),
      }),
      { upsert: true },
    );
  });

  it("accepts 0 to mean 'caching disabled'", async () => {
    const updateOne = jest.fn().mockResolvedValue({ acknowledged: true });
    mockGetCollection.mockResolvedValue({
      findOne: jest.fn().mockResolvedValue({ _id: "platform_settings" }),
      updateOne,
    });
    const { PATCH } = await import("../route");

    const response = await PATCH(
      request("/api/admin/platform-config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slack_discovery_cache_ttl_minutes: 0 }),
      }),
    );

    expect(response.status).toBe(200);
    expect((await response.json()).data.slack_discovery_cache_ttl_minutes).toBe(0);
  });

  it("rejects invalid connector TTLs with a 400", async () => {
    const { PATCH } = await import("../route");

    for (const bad of [-1, 7.5, "ten", 100_000] as unknown[]) {
      await expect(
        PATCH(
          request("/api/admin/platform-config", {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ webex_discovery_cache_ttl_minutes: bad }),
          }),
        ),
      ).rejects.toThrow(/webex_discovery_cache_ttl_minutes/);
    }
  });

  it("allows clearing one connector TTL", async () => {
    const updateOne = jest.fn().mockResolvedValue({ acknowledged: true });
    mockGetCollection.mockResolvedValue({
      findOne: jest.fn().mockResolvedValue({ _id: "platform_settings" }),
      updateOne,
    });
    const { PATCH } = await import("../route");

    const response = await PATCH(
      request("/api/admin/platform-config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ webex_discovery_cache_ttl_minutes: null }),
      }),
    );

    expect(response.status).toBe(200);
    expect(updateOne).toHaveBeenCalledWith(
      { _id: "platform_settings" },
      expect.objectContaining({
        $set: expect.objectContaining({ webex_discovery_cache_ttl_minutes: null }),
      }),
      { upsert: true },
    );
  });

  // ---------------------------------------------------------------------
  // slack_victorops_escalation_agent_id
  //
  // The agent the Slack bot queries for VictorOps on-call lookups. Set in
  // Admin → Integrations → Slack → Advanced. Unlike default_agent_id it does
  // NOT grant any user access, so there's no OpenFGA tuple to reconcile and
  // no public-access ack to require.
  // ---------------------------------------------------------------------

  it("returns slack_victorops_escalation_agent_id from Mongo with source", async () => {
    mockGetCollection.mockResolvedValue({
      findOne: jest.fn().mockResolvedValue({
        _id: "platform_settings",
        slack_victorops_escalation_agent_id: "oncall-agent",
      }),
      updateOne: jest.fn(),
    });
    const { GET } = await import("../route");

    const body = await (await GET(request("/api/admin/platform-config"))).json();

    expect(body.data.slack_victorops_escalation_agent_id).toBe("oncall-agent");
    expect(body.data.slack_victorops_escalation_agent_source).toBe("db");
  });

  it("falls back to SLACK_INTEGRATION_VICTOROPS_AGENT_ID env for the victorops agent", async () => {
    process.env.SLACK_INTEGRATION_VICTOROPS_AGENT_ID = "env-oncall";
    mockGetCollection.mockResolvedValue({
      findOne: jest.fn().mockResolvedValue(null),
      updateOne: jest.fn(),
    });
    try {
      const { GET } = await import("../route");
      const body = await (await GET(request("/api/admin/platform-config"))).json();
      expect(body.data.slack_victorops_escalation_agent_id).toBe("env-oncall");
      expect(body.data.slack_victorops_escalation_agent_source).toBe("env");
    } finally {
      delete process.env.SLACK_INTEGRATION_VICTOROPS_AGENT_ID;
    }
  });

  it("persists slack_victorops_escalation_agent_id on PATCH without writing OpenFGA tuples", async () => {
    const updateOne = jest.fn().mockResolvedValue({ acknowledged: true });
    mockGetCollection.mockResolvedValue({
      findOne: jest.fn().mockResolvedValue({ _id: "platform_settings" }),
      updateOne,
    });
    const { PATCH } = await import("../route");

    const response = await PATCH(
      request("/api/admin/platform-config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        // No acknowledge_public_access required for this field.
        body: JSON.stringify({ slack_victorops_escalation_agent_id: "oncall-agent" }),
      }),
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.slack_victorops_escalation_agent_id).toBe("oncall-agent");
    expect(updateOne).toHaveBeenCalledWith(
      { _id: "platform_settings" },
      expect.objectContaining({
        $set: expect.objectContaining({ slack_victorops_escalation_agent_id: "oncall-agent" }),
      }),
      { upsert: true },
    );
    expect(mockWriteOpenFgaTuples).not.toHaveBeenCalled();
  });

  it("allows clearing the victorops agent with null", async () => {
    const updateOne = jest.fn().mockResolvedValue({ acknowledged: true });
    mockGetCollection.mockResolvedValue({
      findOne: jest.fn().mockResolvedValue({ _id: "platform_settings", slack_victorops_escalation_agent_id: "oncall-agent" }),
      updateOne,
    });
    const { PATCH } = await import("../route");

    const response = await PATCH(
      request("/api/admin/platform-config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slack_victorops_escalation_agent_id: null }),
      }),
    );

    expect(response.status).toBe(200);
    expect(updateOne).toHaveBeenCalledWith(
      { _id: "platform_settings" },
      expect.objectContaining({
        $set: expect.objectContaining({ slack_victorops_escalation_agent_id: null }),
      }),
      { upsert: true },
    );
  });

  it("rejects an invalid victorops agent id with a 400", async () => {
    const { PATCH } = await import("../route");

    await expect(
      PATCH(
        request("/api/admin/platform-config", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ slack_victorops_escalation_agent_id: "bad id with spaces" }),
        }),
      ),
    ).rejects.toThrow(/slack_victorops_escalation_agent_id/);
  });

  // ---------------------------------------------------------------------
  // remote_mcp_catalog
  //
  // Controls which built-in provider tiles the Add Server catalog dialog
  // shows. Default (no config document, or a document that has never
  // touched this field) is "enable all" so the catalog is ready to use.
  // An explicit `enabled_providers: null` continues to mean "show every
  // provider"; an array remains an explicit allowlist.
  // ---------------------------------------------------------------------

  it("defaults remote_mcp_catalog.enabled_providers to null (enable all) when no config document exists", async () => {
    mockGetCollection.mockResolvedValue({
      findOne: jest.fn().mockResolvedValue(null),
      updateOne: jest.fn(),
    });
    const { GET } = await import("../route");

    const body = await (await GET(request("/api/admin/platform-config"))).json();

    expect(body.data.remote_mcp_catalog).toEqual({ enabled_providers: null, custom_entries: [] });
  });

  it("defaults remote_mcp_catalog.enabled_providers to null when the document exists but never set this field", async () => {
    mockGetCollection.mockResolvedValue({
      findOne: jest.fn().mockResolvedValue({ _id: "platform_settings", default_agent_id: "agent-default" }),
      updateOne: jest.fn(),
    });
    const { GET } = await import("../route");

    const body = await (await GET(request("/api/admin/platform-config"))).json();

    expect(body.data.remote_mcp_catalog).toEqual({ enabled_providers: null, custom_entries: [] });
  });

  it("persists an explicit 'Enable all' (enabled_providers: null) and echoes it back on PATCH", async () => {
    const updateOne = jest.fn().mockResolvedValue({ acknowledged: true });
    mockGetCollection.mockResolvedValue({
      findOne: jest.fn().mockResolvedValue({ _id: "platform_settings" }),
      updateOne,
    });
    const { PATCH } = await import("../route");

    const response = await PATCH(
      request("/api/admin/platform-config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          remote_mcp_catalog: { enabled_providers: null, custom_entries: [] },
        }),
      }),
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.remote_mcp_catalog).toEqual({ enabled_providers: null, custom_entries: [] });
    expect(updateOne).toHaveBeenCalledWith(
      { _id: "platform_settings" },
      expect.objectContaining({
        $set: expect.objectContaining({
          remote_mcp_catalog: { enabled_providers: null, custom_entries: [] },
        }),
      }),
      { upsert: true },
    );
  });

  it("GET reflects a previously-saved 'Enable all' as null, not the disable-all default", async () => {
    mockGetCollection.mockResolvedValue({
      findOne: jest.fn().mockResolvedValue({
        _id: "platform_settings",
        remote_mcp_catalog: { enabled_providers: null, custom_entries: [] },
      }),
      updateOne: jest.fn(),
    });
    const { GET } = await import("../route");

    const body = await (await GET(request("/api/admin/platform-config"))).json();

    expect(body.data.remote_mcp_catalog.enabled_providers).toBeNull();
  });

  it("persists a specific enabled_providers allowlist on PATCH and echoes it back on GET", async () => {
    const updateOne = jest.fn().mockResolvedValue({ acknowledged: true });
    mockGetCollection.mockResolvedValue({
      findOne: jest.fn().mockResolvedValue({ _id: "platform_settings" }),
      updateOne,
    });
    const { PATCH } = await import("../route");

    const patchResponse = await PATCH(
      request("/api/admin/platform-config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          remote_mcp_catalog: { enabled_providers: ["amplitude", "linear"], custom_entries: [] },
        }),
      }),
    );

    expect((await patchResponse.json()).data.remote_mcp_catalog.enabled_providers).toEqual([
      "amplitude",
      "linear",
    ]);

    mockGetCollection.mockResolvedValue({
      findOne: jest.fn().mockResolvedValue({
        _id: "platform_settings",
        remote_mcp_catalog: { enabled_providers: ["amplitude", "linear"], custom_entries: [] },
      }),
      updateOne,
    });
    const { GET } = await import("../route");
    const getBody = await (await GET(request("/api/admin/platform-config"))).json();

    expect(getBody.data.remote_mcp_catalog.enabled_providers).toEqual(["amplitude", "linear"]);
  });

  it("returns backwards-compatible RAG ingestor policy defaults when none are stored", async () => {
    mockGetCollection.mockResolvedValue({
      findOne: jest.fn().mockResolvedValue({ _id: "platform_settings" }),
      updateOne: jest.fn(),
    });
    const { GET } = await import("../route");

    const body = await (await GET(request("/api/admin/platform-config"))).json();

    expect(body.data.rag_ingestor_limits).toMatchObject({
      slack: { max_lookback_days: 365, allow_full_history: true },
      web: { max_pages: 5000, allow_non_public_urls: true },
      file: { max_file_size_mb: 10, max_total_upload_size_mb: 25 },
    });
  });

  it("validates and persists a partial RAG ingestor policy as a complete policy", async () => {
    const updateOne = jest.fn().mockResolvedValue({ acknowledged: true });
    mockGetCollection.mockResolvedValue({
      findOne: jest.fn().mockResolvedValue({ _id: "platform_settings" }),
      updateOne,
    });
    const { PATCH } = await import("../route");

    const response = await PATCH(
      request("/api/admin/platform-config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rag_ingestor_limits: { slack: { max_lookback_days: 90 } },
        }),
      }),
    );
    const body = await response.json();

    expect(body.data.rag_ingestor_limits.slack.max_lookback_days).toBe(90);
    expect(body.data.rag_ingestor_limits.web.max_pages).toBe(5000);
    expect(updateOne).toHaveBeenCalledWith(
      { _id: "platform_settings" },
      expect.objectContaining({
        $set: expect.objectContaining({
          rag_ingestor_limits: expect.objectContaining({
            slack: expect.objectContaining({ max_lookback_days: 90 }),
          }),
        }),
      }),
      { upsert: true },
    );
  });

  it("rejects invalid RAG ingestor policy limits", async () => {
    const { PATCH } = await import("../route");

    await expect(
      PATCH(
        request("/api/admin/platform-config", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            rag_ingestor_limits: { web: { max_concurrent_requests: 51 } },
          }),
        }),
      ),
    ).rejects.toMatchObject({ code: "INVALID_RAG_INGESTOR_LIMITS" });
  });

  it("clears the default search team when Search Access teams are disabled", async () => {
    const updateOne = jest.fn().mockResolvedValue({ acknowledged: true });
    mockGetCollection.mockResolvedValue({
      findOne: jest.fn().mockResolvedValue({ _id: "platform_settings" }),
      updateOne,
    });
    const { PATCH } = await import("../route");

    const response = await PATCH(
      request("/api/admin/platform-config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rag_ingestor_limits: { shared: { max_search_teams: 0 } },
        }),
      }),
    );
    const body = await response.json();

    expect(body.data.rag_default_search_team_slug).toBeNull();
    expect(updateOne.mock.calls[0][1].$set.rag_default_search_team_slug).toBeNull();
  });

  it("rejects non-string platform_llm fields instead of silently clearing the setting", async () => {
    const updateOne = jest.fn().mockResolvedValue({ acknowledged: true });
    mockGetCollection.mockResolvedValue({
      findOne: jest.fn().mockResolvedValue({
        _id: "platform_settings",
        platform_llm: { id: "existing-model", provider: "aws-bedrock" },
      }),
      updateOne,
    });
    const { PATCH } = await import("../route");

    await expect(
      PATCH(
        request("/api/admin/platform-config", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ platform_llm: { id: 123, provider: 456 } }),
        }),
      ),
    ).rejects.toMatchObject({ code: "INVALID_PLATFORM_LLM" });

    expect(updateOne).not.toHaveBeenCalled();
  });

  it("saves a valid platform_llm and clears it with an explicit null", async () => {
    const updateOne = jest.fn().mockResolvedValue({ acknowledged: true });
    mockGetCollection.mockResolvedValue({
      findOne: jest.fn().mockResolvedValue({ _id: "platform_settings" }),
      updateOne,
    });
    const { PATCH } = await import("../route");

    const response = await PATCH(
      request("/api/admin/platform-config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ platform_llm: { id: "gpt-5.6-luna", provider: "azure-openai" } }),
      }),
    );
    const body = await response.json();

    expect(body.data.platform_llm).toEqual({ id: "gpt-5.6-luna", provider: "azure-openai" });
    expect(updateOne.mock.calls[0][1].$set.platform_llm).toEqual({
      id: "gpt-5.6-luna",
      provider: "azure-openai",
    });

    const clearResponse = await PATCH(
      request("/api/admin/platform-config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ platform_llm: null }),
      }),
    );
    const clearBody = await clearResponse.json();

    expect(clearBody.data.platform_llm).toBeNull();
    expect(updateOne.mock.calls[1][1].$set.platform_llm).toBeNull();
  });
});

describe("curated override persistence and dismissal revisions", () => {
  it("round-trips normalized overrides and hashes only active source fields", async () => {
    process.env.RELEASE_NOTES_ALLOWED_REPOSITORIES = "https://github.com/example/repository";
    mockWithAuth.mockImplementation((req, handler) => handler(req, { email: "admin@example.test" }, { sub: "admin", role: "admin" }));
    mockRequireAdmin.mockResolvedValue(undefined);
    mockRequireResourcePermission.mockResolvedValue(undefined);
    let override: unknown;
    const updateOne = jest.fn(async (_filter, update) => { override = update.$set['release_notes.override']; return { acknowledged: true }; });
    mockGetCollection.mockResolvedValue({ updateOne, findOne: jest.fn(async () => ({ release_notes: { override } })) });
    const { GET, PATCH } = await import("../route");
    const save = async (value: unknown) => (await (await PATCH(request("/api/admin/platform-config", { method: "PATCH", body: JSON.stringify({ release_notes: { override: value } }) }))).json()).data.release_notes.override_revision;
    const manual = { source: "manual", release_version: "V1.3.2", markdown: "    example command", markdown_repository: "", markdown_path: "", markdown_ref: "", changelog_url: "" };
    const initial = await save(manual);
    expect(updateOne.mock.calls.at(-1)![1].$set['release_notes.override']).toMatchObject({ release_version: "1.3.2", markdown: "    example command" });
    const stored = (await (await GET(request("/api/admin/platform-config"))).json()).data.release_notes;
    expect(stored.override).toMatchObject({ source: "manual", release_version: "1.3.2", markdown: "    example command" });
    expect(stored.override_revision).toBe(initial);
    expect(await save({ ...manual, markdown_path: "docs/inactive.md" })).toBe(initial);
    expect(await save({ ...manual, markdown: "Changed notes" })).not.toBe(initial);
    const repository = { ...manual, source: "repository", markdown_repository: "https://github.com/example/repository", markdown_ref: "primary", markdown_path: "docs/notes.md" };
    const repositoryRevision = await save(repository);
    expect(await save({ ...repository, markdown: "Inactive notes" })).toBe(repositoryRevision);
    expect(await save({ ...repository, markdown_ref: "secondary" })).not.toBe(repositoryRevision);
  });
});
