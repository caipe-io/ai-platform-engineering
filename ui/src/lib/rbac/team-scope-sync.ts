/**
 * Reconcile Keycloak bot permissions at startup. Channel mappings determine
 * the team at message time. Record migration status in MongoDB and log failures
 * so a transient Keycloak outage cannot block UI startup.
 */
import { isMongoDBConfigured } from "@/lib/mongodb";
import { runKeycloakRbacStartupMigration } from "@/lib/rbac/keycloak-rbac-reconciliation";

export async function syncTeamScopesOnStartup(): Promise<void> {
  if (!isMongoDBConfigured) {
    console.log("[TeamScopeSync] Mongo not configured; skipping");
    return;
  }
  // Allow ops to opt out (e.g. local dev without a real Keycloak).
  if (process.env.SKIP_TEAM_SCOPE_SYNC === "1") {
    console.log("[TeamScopeSync] SKIP_TEAM_SCOPE_SYNC=1; skipping");
    return;
  }
  if (!process.env.KEYCLOAK_URL) {
    console.log("[TeamScopeSync] KEYCLOAK_URL not set; skipping");
    return;
  }

  const result = await runKeycloakRbacStartupMigration({ actor: "webui-startup" });
  console.log(
    `[TeamScopeSync] Keycloak RBAC migration ${result.status}: ` +
      `teams=${result.counts.team_scopes_reconciled ?? 0} warnings=${result.warnings.length}`
  );
}
