/**
 * @jest-environment node
 */

import { NextRequest } from "next/server";

const mockAuthorize = jest.fn();
const mockCheckUniversalRebacRelationship = jest.fn();

jest.mock("@/lib/authz", () => ({
  authorize: (...args: unknown[]) => mockAuthorize(...args),
}));

jest.mock("@/lib/rbac/openfga", () => ({
  checkUniversalRebacRelationship: (...args: unknown[]) =>
    mockCheckUniversalRebacRelationship(...args),
}));

jest.mock("@/lib/jwt-validation", () => ({
  validateLocalSkillsJWT: jest.fn(async () => null),
  validateBearerJWT: jest.fn(async () => ({
    sub: "test-user",
    email: "test-user@example.com",
    name: "Test User",
  })),
}));

jest.mock("@/lib/config", () => ({
  getConfig: (key: string) => key === "ssoEnabled",
}));

jest.mock("next-auth", () => ({
  getServerSession: jest.fn(async () => null),
}));

jest.mock("@/lib/auth-config", () => ({
  authOptions: {},
  isBootstrapAdmin: jest.fn().mockReturnValue(false),
  REQUIRED_ADMIN_GROUP: "",
}));

async function checkAccess(): Promise<Response> {
  const { POST } = await import("../access-check/route");
  return POST(
    new NextRequest("https://example.test/api/integrations/slack/channels/T123456789/C123456789/access-check", {
      method: "POST",
      headers: {
        Authorization: "Bearer test-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        resource: { type: "agent", id: "example-agent" },
        action: "use",
      }),
    }),
    { params: Promise.resolve({ workspaceId: "T123456789", channelId: "C123456789" }) },
  );
}

describe("Slack runtime access-check route", () => {
  beforeEach(() => {
    jest.resetModules();
    jest.replaceProperty(process, "env", { ...process.env, SLACK_WORKSPACE_ALIAS: "example" });
    mockCheckUniversalRebacRelationship.mockReset();
    mockAuthorize.mockReset().mockImplementation(async ({ action }: { action: string }) => ({
      decision: action === "read" ? "ALLOW" : "DENY",
    }));
  });

  afterEach(() => jest.restoreAllMocks());

  it("returns the channel grant to a caller with channel read access", async () => {
    mockCheckUniversalRebacRelationship.mockResolvedValueOnce({ allowed: true });
    const response = await checkAccess();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data).toMatchObject({
      allowed: true,
      channel_allowed: true,
      reason: "allowed",
    });
    expect(mockAuthorize).toHaveBeenCalledWith({
      subject: { type: "user", id: "test-user" },
      resource: { type: "slack_channel", id: "example--C123456789" },
      action: "read",
    });
    expect(mockCheckUniversalRebacRelationship).toHaveBeenCalledWith({
      subject: { type: "slack_channel", id: "example--C123456789" },
      resource: { type: "agent", id: "example-agent" },
      action: "use",
    });
  });

  it("denies when channel grant is missing", async () => {
    mockCheckUniversalRebacRelationship.mockResolvedValueOnce({ allowed: false });
    const response = await checkAccess();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data).toMatchObject({
      allowed: false,
      channel_allowed: false,
      reason: "missing_channel_grant",
    });
  });

  it("denies callers without channel read access before checking the grant", async () => {
    mockAuthorize.mockResolvedValue({ decision: "DENY" });

    const response = await checkAccess();

    expect(response.status).toBe(403);
    expect(await response.json()).not.toHaveProperty("data");
    expect(mockCheckUniversalRebacRelationship).not.toHaveBeenCalled();
  });
});
