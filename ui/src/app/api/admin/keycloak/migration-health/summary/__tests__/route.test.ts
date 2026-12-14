/**
 * @jest-environment node
 */

import { NextRequest } from "next/server";

import { resetServerCacheForTests } from "@/lib/server-cache";

import { GET } from "../route";

const mockRequireMigrationAdmin = jest.fn();
const mockGetKeycloakMigrationHealth = jest.fn();

jest.mock("../../../../rebac/migrations/_lib", () => ({
  requireMigrationAdmin: (...args: unknown[]) => mockRequireMigrationAdmin(...args),
}));

jest.mock("@/lib/rbac/keycloak-migration-health", () => ({
  getKeycloakMigrationHealth: (...args: unknown[]) =>
    mockGetKeycloakMigrationHealth(...args),
}));

function request(): NextRequest {
  return new NextRequest(new URL("/api/admin/keycloak/migration-health/summary", "http://localhost:3000"), {
    headers: { Authorization: "Bearer test-token" },
  });
}

function buildHealth(overrides: {
  reachable?: boolean;
  status?: string;
  configured?: boolean;
  failing?: number;
  unknown?: number;
  passing?: number;
  invariantsOmitted?: boolean;
} = {}) {
  const {
    reachable = true,
    status = reachable ? "reachable" : "unreachable",
    configured = true,
    failing = 0,
    unknown = 0,
    passing = 10,
    invariantsOmitted = false,
  } = overrides;
  return {
    keycloak: {
      configured,
      reachable,
      status,
      realm: "caipe",
      last_probe_at: "2026-05-24T13:00:00.000Z",
    },
    schema_area: {
      area: "keycloak_rbac_mappings",
      current_version: 1,
      target_version: 1,
      status: "current",
    },
    migration: { id: "keycloak_rbac_mapping_reconciliation_v1", manifest_status: "completed" },
    blocking: { is_blocking: false, blocking_required_count: 0 },
    keycloak_invariants: invariantsOmitted
      ? undefined
      : {
          summary: {
            total: passing + failing + unknown,
            passing,
            failing,
            unknown,
            reconcile_now_recommended: failing > 0,
          },
          items: [],
        },
  };
}

beforeEach(async () => {
  jest.clearAllMocks();
  delete process.env.CAIPE_CACHE_REDIS_URL;
  await resetServerCacheForTests();
  mockRequireMigrationAdmin.mockResolvedValue({
    user: { email: "admin@example.com" },
    session: {},
  });
});

afterEach(() => jest.restoreAllMocks());

describe("GET /api/admin/keycloak/migration-health/summary", () => {
  it("flags has_issues when invariants are failing and surfaces summary counts", async () => {
    mockGetKeycloakMigrationHealth.mockResolvedValueOnce(
      buildHealth({ failing: 3, unknown: 1, passing: 8 }),
    );

    const response = await GET(request());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data).toMatchObject({
      configured: true,
      reachable: true,
      realm: "caipe",
      has_issues: true,
      cached: false,
      invariants: {
        total: 12,
        passing: 8,
        failing: 3,
        unknown: 1,
        reconcile_now_recommended: true,
      },
    });
  });

  it("flags has_issues when Keycloak is configured but unreachable, even with no failing invariants", async () => {
    mockGetKeycloakMigrationHealth.mockResolvedValueOnce(
      buildHealth({ reachable: false, invariantsOmitted: true }),
    );

    const response = await GET(request());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.has_issues).toBe(true);
    expect(body.data.invariants).toBeNull();
  });

  it("flags has_issues for admin authorization errors without marking Keycloak unreachable", async () => {
    mockGetKeycloakMigrationHealth.mockResolvedValueOnce(
      buildHealth({
        reachable: true,
        status: "admin_authorization_error",
        invariantsOmitted: true,
      }),
    );

    const response = await GET(request());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data).toMatchObject({
      configured: true,
      reachable: true,
      status: "admin_authorization_error",
      has_issues: true,
      invariants: null,
    });
  });

  it("returns has_issues=false when Keycloak is healthy and invariants pass", async () => {
    mockGetKeycloakMigrationHealth.mockResolvedValueOnce(buildHealth({ passing: 12 }));

    const response = await GET(request());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.has_issues).toBe(false);
    expect(body.data.invariants.failing).toBe(0);
  });

  it("serves repeat calls from the 60s cache without round-tripping Keycloak", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(1_000);
    mockGetKeycloakMigrationHealth
      .mockResolvedValueOnce(buildHealth({ failing: 1 }))
      .mockResolvedValueOnce(buildHealth({ failing: 0 }));

    const first = await GET(request());
    now.mockReturnValue(60_999);
    mockRequireMigrationAdmin.mockResolvedValueOnce({ user: { email: "secondary@example.test" } });
    const second = await GET(request());
    const firstBody = await first.json();
    const secondBody = await second.json();

    expect(mockGetKeycloakMigrationHealth).toHaveBeenCalledTimes(1);
    expect(firstBody.data.cached).toBe(false);
    expect(secondBody.data.cached).toBe(true);
    expect(secondBody.data.fetched_at).toBe(firstBody.data.fetched_at);
    expect(secondBody.data.invariants.failing).toBe(1);

    now.mockReturnValue(61_000);
    const refreshed = await (await GET(request())).json();
    expect(refreshed.data).toMatchObject({ cached: false, has_issues: false });
    expect(mockGetKeycloakMigrationHealth).toHaveBeenCalledTimes(2);
  });

  it("shares summaries only when the effective admin password fallback policy matches", async () => {
    jest.replaceProperty(process, "env", { ...process.env, NODE_ENV: "production" });
    delete process.env.ALLOW_KEYCLOAK_ADMIN_PASSWORD_FALLBACK;
    mockGetKeycloakMigrationHealth
      .mockResolvedValueOnce(buildHealth({ status: "admin_authorization_error" }))
      .mockResolvedValueOnce(buildHealth());
    const read = async () => (await (await GET(request())).json()).data;

    expect(await read()).toMatchObject({ cached: false, has_issues: true });
    process.env.ALLOW_KEYCLOAK_ADMIN_PASSWORD_FALLBACK = "false";
    expect(await read()).toMatchObject({ cached: true, has_issues: true });
    process.env.ALLOW_KEYCLOAK_ADMIN_PASSWORD_FALLBACK = "1";
    expect(await read()).toMatchObject({ cached: false, has_issues: false });
    process.env.ALLOW_KEYCLOAK_ADMIN_PASSWORD_FALLBACK = " TRUE ";
    expect(await read()).toMatchObject({ cached: true, has_issues: false });
    expect(mockGetKeycloakMigrationHealth).toHaveBeenCalledTimes(2);
  });

  it("does not hide a failed admin client behind another replica's successful probe", async () => {
    const environment = jest.replaceProperty(process, "env", { ...process.env, KEYCLOAK_ADMIN_CLIENT_SECRET: "primary" });
    mockGetKeycloakMigrationHealth
      .mockResolvedValueOnce(buildHealth())
      .mockResolvedValueOnce(buildHealth({ status: "admin_authorization_error", invariantsOmitted: true }));
    await GET(request());
    environment.replaceValue({ ...process.env, KEYCLOAK_ADMIN_CLIENT_SECRET: "secondary" });
    const body = await (await GET(request())).json();
    expect(body.data).toMatchObject({ cached: false, has_issues: true, status: "admin_authorization_error" });
    expect(mockGetKeycloakMigrationHealth).toHaveBeenCalledTimes(2);
  });

  it("propagates the admin guard rejection even with a warm cache", async () => {
    mockGetKeycloakMigrationHealth.mockResolvedValueOnce(buildHealth());
    await GET(request());
    mockRequireMigrationAdmin.mockRejectedValueOnce(
      Object.assign(new Error("Forbidden"), { statusCode: 403 }),
    );

    const response = await GET(request());
    expect(response.status).toBe(403);
    expect(mockGetKeycloakMigrationHealth).toHaveBeenCalledTimes(1);
  });
});
