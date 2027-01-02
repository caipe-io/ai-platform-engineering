import { test, expect } from "./persona-fixture";

// The dry-run/apply API was replaced by the directory-sync routes. These need
// no IdP credentials to read, so the e2e stack covers their admin gate.
const STATUS_PATH = "/api/admin/identity-group-sync/directory-sync/status";
const SETTINGS_PATH = "/api/admin/identity-group-sync/directory-sync/settings";

test.describe("@rbac Identity Group Sync directory sync", () => {
  test("admins can read directory sync status and settings; non-admins are denied", async ({
    persona,
    apiContext,
  }) => {
    const status = await apiContext.get(STATUS_PATH);
    const settings = await apiContext.get(SETTINGS_PATH);

    if (persona !== "alice_admin") {
      expect(status.status(), `${persona} should not read directory sync status`).toBe(403);
      expect(settings.status(), `${persona} should not read directory sync settings`).toBe(403);
      return;
    }

    expect(status.status()).toBe(200);
    const statusBody = await status.json();
    expect(typeof statusBody.data?.provider).toBe("string");
    expect(Array.isArray(statusBody.data?.connectors)).toBe(true);
    expect(Array.isArray(statusBody.data?.recent_runs)).toBe(true);

    expect(settings.status()).toBe(200);
    expect((await settings.json()).data).toHaveProperty("settings");
  });
});
