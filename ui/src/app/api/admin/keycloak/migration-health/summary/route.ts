import { createHash } from "node:crypto";

import { NextRequest } from "next/server";

import { successResponse, withErrorHandler } from "@/lib/api-middleware";
import { adminPasswordFallbackAllowed, getKeycloakRealm } from "@/lib/rbac/keycloak-admin";
import { getKeycloakMigrationHealth } from "@/lib/rbac/keycloak-migration-health";
import { getOrLoad } from "@/lib/server-cache";

import { requireMigrationAdmin } from "../../../rebac/migrations/_lib";

// The header shares only realm health and aggregate counts. The full panel
// reads live inspector details and actor-specific migration overrides.
interface KeycloakHealthSummary {
  configured: boolean;
  reachable: boolean;
  status:
    | "unconfigured"
    | "reachable"
    | "unreachable"
    | "admin_authorization_error"
    | "reconciliation_error";
  realm: string;
  invariants: {
    total: number;
    passing: number;
    failing: number;
    unknown: number;
    reconcile_now_recommended: boolean;
  } | null;
  /**
   * `true` whenever an admin should pay attention: Keycloak is configured
   * but unreachable or has an admin/reconciliation error, OR there is at
   * least one failing invariant. Computed
   * server-side so the client chip stays trivial.
   */
  has_issues: boolean;
}

const SUMMARY_TTL_MS = 60_000;

function buildSummary(
  health: Awaited<ReturnType<typeof getKeycloakMigrationHealth>>,
): KeycloakHealthSummary {
  const invariants = health.keycloak_invariants
    ? {
        total: health.keycloak_invariants.summary.total,
        passing: health.keycloak_invariants.summary.passing,
        failing: health.keycloak_invariants.summary.failing,
        unknown: health.keycloak_invariants.summary.unknown,
        reconcile_now_recommended:
          health.keycloak_invariants.summary.reconcile_now_recommended,
      }
    : null;

  const has_issues =
    (health.keycloak.configured &&
      (health.keycloak.status ?? (health.keycloak.reachable ? "reachable" : "unreachable")) !== "reachable") ||
    (invariants?.failing ?? 0) > 0;

  return {
    configured: health.keycloak.configured,
    reachable: health.keycloak.reachable,
    status: health.keycloak.status ?? (health.keycloak.reachable ? "reachable" : "unreachable"),
    realm: health.keycloak.realm,
    invariants,
    has_issues,
  };
}

export const GET = withErrorHandler(async (request: NextRequest) => {
  const { user } = await requireMigrationAdmin(request);

  const { value, state, computedAt } = await getOrLoad({
    namespace: "keycloak.migration-health-summary",
    freshMs: SUMMARY_TTL_MS,
    staleMs: SUMMARY_TTL_MS,
    maxEntries: 1,
    loadPool: "routes",
    allowLocalOnContention: true,
  }, {
    url: process.env.KEYCLOAK_URL,
    realm: getKeycloakRealm(),
    database: process.env.MONGODB_DATABASE,
    adminClient: process.env.KEYCLOAK_ADMIN_CLIENT_ID,
    // During credential rotation one replica's successful probe can mask another's failure.
    credential: createHash("sha256").update(process.env.KEYCLOAK_ADMIN_CLIENT_SECRET ?? "").digest("hex"),
    adminAuthMode: adminPasswordFallbackAllowed() ? "client-with-fallback" : "client-only",
    slackClient: process.env.KEYCLOAK_BOT_CLIENT_ID,
    webexClient: process.env.KEYCLOAK_WEBEX_BOT_CLIENT_ID,
    audience: process.env.CAIPE_PLATFORM_AUDIENCE,
  }, async () => buildSummary(await getKeycloakMigrationHealth({ actor: user.email })));
  return successResponse({ ...value, cached: state !== "miss", fetched_at: new Date(computedAt).toISOString() });
});
