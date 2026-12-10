import { test, expect } from "./persona-fixture";

// The e2e UI keeps the default SLACK_WORKSPACE_ALIAS, which names the Slack
// channel subject in OpenFGA regardless of the workspace in the route.
const SLACK_WORKSPACE_ALIAS = process.env.E2E_SLACK_WORKSPACE_ALIAS ?? "CAIPE";

test.describe("@rbac ReBAC graph and access checker", () => {
  test("admins can query graph scopes and explain access decisions", async ({ persona, apiContext }) => {
    test.skip(persona !== "alice_admin", "Alice owns graph/access-check smoke coverage");

    // Staged change sets were removed; a Slack channel grant is the current
    // admin path that writes a direct relationship to OpenFGA.
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const channelId = `CGRAPH${suffix.replace(/[^a-z0-9]/gi, "").toUpperCase()}`;
    const agentId = `graph-access-${suffix}`;

    const grant = await apiContext.put(`/api/admin/slack/channels/TGRAPHSMOKE/${channelId}/resources`, {
      data: { grants: [{ resource: { type: "agent", id: agentId }, actions: ["use"] }] },
    });
    expect(grant.status()).toBe(200);

    const graph = await apiContext.get(`/api/admin/rebac/graph?resource_type=agent&resource_id=${agentId}`);
    expect(graph.status()).toBe(200);
    expect((await graph.json()).data?.edges?.length).toBeGreaterThan(0);

    const relationships = await apiContext.get(`/api/admin/rebac/resources/agent/${agentId}/relationships`);
    expect(relationships.status()).toBe(200);

    const check = await apiContext.post("/api/admin/rebac/check", {
      data: {
        relationship: {
          subject: { type: "slack_channel", id: `${SLACK_WORKSPACE_ALIAS}--${channelId}` },
          action: "use",
          resource: { type: "agent", id: agentId },
        },
      },
    });
    expect(check.status()).toBe(200);
    const checkBody = await check.json();
    expect(checkBody.data?.allowed).toBe(true);
    expect(checkBody.data?.explanation?.reason).toBe("relationship_allowed");
  });
});
