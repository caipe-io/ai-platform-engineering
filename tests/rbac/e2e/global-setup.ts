/**
 * Playwright global setup: create the persona users in Keycloak before any
 * spec resolves the persona token fixture.
 */

import { ensurePersonaUsers } from "../fixtures/keycloak-personas";

export default async function globalSetup(): Promise<void> {
  await ensurePersonaUsers();
}
