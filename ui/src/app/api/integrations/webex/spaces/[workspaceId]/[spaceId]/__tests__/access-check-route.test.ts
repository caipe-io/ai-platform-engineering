/**
 * @jest-environment node
 */

import { NextRequest } from "next/server";

const mockAuthorize = jest.fn();
const mockCheckUniversalRebacRelationship = jest.fn();
const mockRequireAvailableWebexBotPolicy = jest.fn();

jest.mock("@/lib/authz", () => ({
  authorize: (...args: unknown[]) => mockAuthorize(...args),
}));

jest.mock("@/lib/rbac/openfga", () => ({
  checkUniversalRebacRelationship: (...args: unknown[]) =>
    mockCheckUniversalRebacRelationship(...args),
}));
jest.mock("@/lib/webex-bot-policy", () => ({
  requireAvailableWebexBotPolicy: (...args: unknown[]) =>
    mockRequireAvailableWebexBotPolicy(...args),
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
    new NextRequest("https://example.test/api/integrations/webex/spaces/workspace-1/space-1/access-check", {
      method: "POST",
      headers: {
        Authorization: "Bearer test-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        bot_id: "primary",
        resource: { type: "agent", id: "example-agent" },
        action: "use",
      }),
    }),
    { params: Promise.resolve({ workspaceId: "workspace-1", spaceId: "space-1" }) },
  );
}

describe("Webex runtime access-check route", () => {
  beforeEach(() => {
    jest.resetModules();
    jest.replaceProperty(process, "env", { ...process.env, WEBEX_WORKSPACE_ALIAS: "example" });
    mockCheckUniversalRebacRelationship.mockReset();
    mockAuthorize.mockReset().mockImplementation(async ({ action }: { action: string }) => ({
      decision: action === "read" ? "ALLOW" : "DENY",
    }));
    mockRequireAvailableWebexBotPolicy.mockReset().mockResolvedValue({
      id: "primary",
      name: "Primary",
      available: true,
    });
  });

  afterEach(() => jest.restoreAllMocks());

  it("returns the bot installation grant to a caller with space read access", async () => {
    mockCheckUniversalRebacRelationship.mockResolvedValueOnce({ allowed: true });
    const response = await checkAccess();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data).toMatchObject({
      allowed: true,
      space_allowed: true,
      reason: "allowed",
    });
    expect(mockAuthorize).toHaveBeenCalledWith({
      subject: { type: "user", id: "test-user" },
      resource: { type: "webex_space", id: "example--space-1" },
      action: "read",
    });
    expect(mockCheckUniversalRebacRelationship).toHaveBeenCalledTimes(1);
    expect(mockCheckUniversalRebacRelationship).toHaveBeenCalledWith({
      subject: {
        type: "webex_bot_installation",
        id: "primary--example--space-1",
      },
      action: "use",
      resource: { type: "agent", id: "example-agent" },
    });
  });

  it("denies when the space grant is missing", async () => {
    mockCheckUniversalRebacRelationship.mockResolvedValueOnce({ allowed: false });
    const response = await checkAccess();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data).toMatchObject({
      allowed: false,
      space_allowed: false,
      reason: "missing_space_grant",
    });
  });

  it("denies callers without space read access before looking up the bot or grant", async () => {
    mockAuthorize.mockResolvedValue({ decision: "DENY" });

    const response = await checkAccess();

    expect(response.status).toBe(403);
    expect(await response.json()).not.toHaveProperty("data");
    expect(mockRequireAvailableWebexBotPolicy).not.toHaveBeenCalled();
    expect(mockCheckUniversalRebacRelationship).not.toHaveBeenCalled();
  });
});
