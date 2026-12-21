/**
 * Seed configuration and reconcile Keycloak permissions before serving requests.
 * Keep reconciliation inside `applySeedConfig` so Turbopack bundles both together.
 */

let helperRetentionTimer: ReturnType<typeof setInterval> | undefined;

export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.AGENTIC_APPS_INSTALL_ENABLED === "true") {
    const { loadConfiguredAgenticApps } = await import("./lib/agentic-apps/config");
    const { validateAgenticAppTokenConfiguration } = await import(
      "./lib/agentic-apps/tokens"
    );
    const apps = loadConfiguredAgenticApps();
    validateAgenticAppTokenConfiguration();
    console.log(`[external-apps] Validated ${apps.length} configured App(s)`);
  }
  const { applySeedConfig } = await import("./lib/seed-config");
  await applySeedConfig();
  const { startConfigDrivenRagSourceReconciler } = await import(
    "./lib/config-driven-rag-sources.server"
  );
  startConfigDrivenRagSourceReconciler();

  // Start the IdP directory-sync scheduler so the "Enable background sync"
  // schedule (Identity Sync admin tab) actually fires. Idempotent and
  // replica-safe (per-minute fires are claimed atomically in Mongo).
  const { startIdpSyncScheduler } = await import("./lib/rbac/idp-sync-scheduler");
  startIdpSyncScheduler();
  const { startNotificationDeliveries } = await import("./lib/notifications/delivery.server");
  startNotificationDeliveries();

  const { isMongoDBConfigured } = await import("./lib/mongodb");
  if (isMongoDBConfigured && !helperRetentionTimer) {
    const { HELPER_LIFECYCLE_SWEEP_INTERVAL_MS, sweepHelperConversationLifecycle } = await import(
      "./lib/platform-helper-lifecycle.server"
    );
    const sweepHelperRetention = () => {
      void sweepHelperConversationLifecycle().catch(error => {
        console.error("[Helper retention] Cleanup will retry on a later pass", error);
      });
    };
    helperRetentionTimer = setInterval(sweepHelperRetention, HELPER_LIFECYCLE_SWEEP_INTERVAL_MS);
    helperRetentionTimer.unref?.();
    sweepHelperRetention();
  }
}
