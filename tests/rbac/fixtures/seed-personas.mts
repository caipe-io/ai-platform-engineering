/**
 * Create the RBAC e2e persona users from the command line.
 *
 * `make test-rbac-up` runs this after Keycloak is healthy and before caipe-ui
 * starts. The UI creates a Keycloak user for each BOOTSTRAP_ADMIN_EMAILS entry
 * that has none, so the admin persona must exist first for the UI to reuse it.
 *
 * Usage: node tests/rbac/fixtures/seed-personas.mts (Node 22.18+ or 24)
 */

import { ensurePersonaUsers } from "./keycloak-personas.ts";

await ensurePersonaUsers();
console.log("[seed-personas] persona users are ready");
