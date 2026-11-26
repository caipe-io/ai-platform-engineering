/** @jest-environment node */

const mockUpdateOne = jest.fn();
const mockMongo = { configured: true };

jest.mock("@/lib/mongodb", () => ({
  get isMongoDBConfigured() {
    return mockMongo.configured;
  },
  getCollection: jest.fn(async () => ({ updateOne: mockUpdateOne })),
}));

jest.mock("@/lib/rbac/keycloak-admin", () => ({
  isValidTeamSlug: (slug: string) => /^[a-z0-9][a-z0-9-]*[a-z0-9]$|^[a-z0-9]$/.test(slug) && slug.length <= 63,
}));

import {
  ensureLlmGatewayDefaultTeam,
  getLlmGatewayDefaultTeam,
  resolveLlmGatewayTeam,
} from "@/lib/llm-gateway/default-team";

const enabled = { LLM_GATEWAY_ENABLED: "true" };

describe("LLM gateway default team", () => {
  beforeEach(() => {
    mockMongo.configured = true;
    mockUpdateOne.mockReset();
  });

  it("defaults to platform and normalises the configured slug", () => {
    expect(getLlmGatewayDefaultTeam({})).toBe("platform");
    expect(getLlmGatewayDefaultTeam({ LLM_GATEWAY_DEFAULT_TEAM: " Team-Example " })).toBe("team-example");
  });

  it("rejects an invalid slug instead of charging an unknown team", () => {
    expect(() => getLlmGatewayDefaultTeam({ LLM_GATEWAY_DEFAULT_TEAM: "not a slug" })).toThrow(/not a valid team slug/);
  });

  it("charges the owning team, else the default team", () => {
    expect(resolveLlmGatewayTeam({ owner_team_slug: "team-example" }, {})).toBe("team-example");
    expect(resolveLlmGatewayTeam({ owner_team_slug: "  " }, {})).toBe("platform");
    expect(resolveLlmGatewayTeam({ owner_team_slug: null }, { LLM_GATEWAY_DEFAULT_TEAM: "secondary" })).toBe("secondary");
    expect(resolveLlmGatewayTeam({}, {})).toBe("platform");
  });

  it("does nothing while routing is disabled", async () => {
    await expect(ensureLlmGatewayDefaultTeam({})).resolves.toMatchObject({ status: "skipped" });
    expect(mockUpdateOne).not.toHaveBeenCalled();
  });

  it("does nothing without MongoDB", async () => {
    mockMongo.configured = false;
    await expect(ensureLlmGatewayDefaultTeam(enabled)).resolves.toMatchObject({ status: "skipped" });
    expect(mockUpdateOne).not.toHaveBeenCalled();
  });

  it("creates a system-managed team only when it is missing", async () => {
    mockUpdateOne.mockResolvedValue({ upsertedCount: 1 });
    const now = new Date("2026-01-01T00:00:00Z");

    await expect(ensureLlmGatewayDefaultTeam(enabled, now)).resolves.toEqual({ status: "created", team_slug: "platform" });
    const [filter, update, options] = mockUpdateOne.mock.calls[0];
    expect(filter).toEqual({ slug: "platform" });
    expect(options).toEqual({ upsert: true });
    expect(Object.keys(update)).toEqual(["$setOnInsert"]);
    expect(update.$setOnInsert).toMatchObject({ slug: "platform", is_system_managed: true, source: "system", created_at: now });
  });

  it("leaves an existing team unchanged", async () => {
    mockUpdateOne.mockResolvedValue({ upsertedCount: 0 });
    await expect(ensureLlmGatewayDefaultTeam(enabled)).resolves.toEqual({ status: "exists", team_slug: "platform" });
  });

  it("reports failures without throwing", async () => {
    mockUpdateOne.mockRejectedValue(new Error("connection refused"));
    await expect(ensureLlmGatewayDefaultTeam(enabled)).resolves.toEqual({
      status: "failed",
      team_slug: "platform",
      reason: "connection refused",
    });
    await expect(
      ensureLlmGatewayDefaultTeam({ ...enabled, LLM_GATEWAY_DEFAULT_TEAM: "not a slug" }),
    ).resolves.toMatchObject({ status: "failed" });
  });
});
