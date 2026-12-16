import { test, expect } from "./identity-group-rebac-fixture";

test.describe("@rbac Slack channel ReBAC", () => {
  test("admins can grant a channel multiple resources and check access", async ({ persona, apiContext }) => {
    test.skip(persona !== "alice_admin", "Alice owns Slack channel ReBAC smoke coverage");

    const workspaceId = "TUS6SMOKE";
    const channelId = "CUS6SMOKE";
    const resourceId = `slack-agent-${Date.now()}`;

    const put = await apiContext.put(
      `/api/admin/slack/channels/${workspaceId}/${channelId}/resources`,
      {
        data: {
          grants: [{ resource: { type: "agent", id: resourceId }, actions: ["use"] }],
        },
      }
    );
    expect(put.status()).toBe(200);
    expect((await put.json()).data?.grants?.length).toBeGreaterThan(0);

    const resources = await apiContext.get(
      `/api/admin/slack/channels/${workspaceId}/${channelId}/resources`
    );
    expect(resources.status()).toBe(200);
    expect((await resources.json()).data?.grants?.[0]?.resource?.id).toBe(resourceId);

    const check = await apiContext.post(
      `/api/integrations/slack/channels/${workspaceId}/${channelId}/access-check`,
      {
        data: {
          resource: { type: "agent", id: resourceId },
          action: "use",
        },
      }
    );
    expect(check.status()).toBe(200);
    const checkBody = await check.json();
    expect(checkBody.data?.allowed).toBe(true);
    expect(checkBody.data?.channel_allowed).toBe(true);
    expect(checkBody.data?.reason).toBe("allowed");
  });
});
