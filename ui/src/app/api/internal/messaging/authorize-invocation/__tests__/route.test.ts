/** @jest-environment node */

import { NextRequest } from "next/server";

import { authorize } from "@/lib/authz";
import { validateBearerJWT } from "@/lib/jwt-validation";
import { checkUniversalRebacRelationship } from "@/lib/rbac/openfga";
import { requireAvailableWebexBotPolicy } from "@/lib/webex-bot-policy";

import { POST } from "../route";

jest.mock("@/lib/authz", () => ({ authorize: jest.fn() }));
jest.mock("@/lib/jwt-validation", () => ({ validateBearerJWT: jest.fn() }));
jest.mock("@/lib/rbac/openfga", () => ({ checkUniversalRebacRelationship: jest.fn() }));
jest.mock("@/lib/webex-bot-policy", () => ({ requireAvailableWebexBotPolicy: jest.fn() }));

const slack = {
  provider: "slack", workspace_id: "example-workspace", channel_id: "C123", agent_id: "example-agent",
};
const webex = {
  provider: "webex", workspace_id: "example-workspace", space_id: "example-space",
  bot_id: "primary", agent_id: "example-agent",
};
const human = { email: "test-user@example.com", name: "Test User", groups: [], sub: "test-user" };
const slackCredential = "s".repeat(43);
const webexCredential = "w".repeat(43);

function request(body: object, authorization = "Bearer test-token", credential = slackCredential) {
  return POST(new NextRequest("https://example.test/api/internal/messaging/authorize-invocation", {
    method: "POST",
    headers: {
      Authorization: authorization,
      "Content-Type": "application/json",
      "X-CAIPE-Messaging-Token": credential,
    },
    body: JSON.stringify(body),
  }), {});
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.replaceProperty(process, "env", {
    ...process.env,
    KEYCLOAK_BOT_CLIENT_ID: "example-slack-bot",
    KEYCLOAK_WEBEX_BOT_CLIENT_ID: "example-webex-bot",
    OIDC_CLIENT_ID: "example-browser",
    SLACK_MESSAGING_INTERNAL_TOKEN: slackCredential,
    WEBEX_MESSAGING_INTERNAL_TOKEN: webexCredential,
    SLACK_WORKSPACE_ALIAS: "",
    WEBEX_WORKSPACE_ALIAS: "",
  });
  jest.mocked(validateBearerJWT).mockResolvedValue({ ...human, authorizedParty: "example-slack-bot" });
  jest.mocked(checkUniversalRebacRelationship).mockResolvedValue({ allowed: true });
  jest.mocked(authorize).mockResolvedValue({
    decision: "ALLOW", reason: "POLICY_ALLOW",
  } as Awaited<ReturnType<typeof authorize>>);
});

afterEach(() => jest.restoreAllMocks());

it.each(["", "x".repeat(43)])("requires the independent credential before looking up any grants", async (credential) => {
  expect((await request(slack, "Bearer test-token", credential)).status).toBe(401);
  expect(validateBearerJWT).not.toHaveBeenCalled();
  expect(checkUniversalRebacRelationship).not.toHaveBeenCalled();
});

it("rejects another provider's credential even with the correct execution token", async () => {
  expect((await request(slack, "Bearer test-token", webexCredential)).status).toBe(403);
  expect(checkUniversalRebacRelationship).not.toHaveBeenCalled();
});

it("rejects a credential configured for both providers", async () => {
  process.env.WEBEX_MESSAGING_INTERNAL_TOKEN = slackCredential;
  expect((await request(slack)).status).toBe(401);
  expect(validateBearerJWT).not.toHaveBeenCalled();
});

it("requires a bearer verified against the primary issuer", async () => {
  expect((await request(slack, "")).status).toBe(401);
  expect(validateBearerJWT).not.toHaveBeenCalled();

  jest.mocked(validateBearerJWT).mockRejectedValueOnce(new Error("invalid bearer"));
  expect((await request(slack)).status).toBe(401);
  expect(validateBearerJWT).toHaveBeenCalledWith("test-token", { primaryOnly: true });
  expect(checkUniversalRebacRelationship).not.toHaveBeenCalled();
});

it.each(["example-browser", "example-webex-bot"])(
  "rejects a Slack request from %s before evaluating the assignment",
  async (authorizedParty) => {
    jest.mocked(validateBearerJWT).mockResolvedValueOnce({ ...human, authorizedParty });
    expect((await request(slack)).status).toBe(403);
    expect(checkUniversalRebacRelationship).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
  },
);

it("takes the execution subject exclusively from the verified token", async () => {
  expect((await request({ ...slack, subject: "example-service" })).status).toBe(400);
  expect(checkUniversalRebacRelationship).not.toHaveBeenCalled();
});

it.each([
  { type: "user", id: "test-user", isServiceAccount: false },
  { type: "service_account", id: "example-service", isServiceAccount: true },
])("allows a Slack invocation as $type with an assignment and agent use", async ({ type, id, isServiceAccount }) => {
  jest.mocked(validateBearerJWT).mockResolvedValueOnce({
    ...human, authorizedParty: "example-slack-bot", sub: id, isServiceAccount,
  });
  const response = await request(slack);

  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ data: { allowed: true, channel_allowed: true } });
  expect(checkUniversalRebacRelationship).toHaveBeenCalledWith({
    subject: { type: "slack_channel", id: "example-workspace--C123" },
    resource: { type: "agent", id: "example-agent" },
    action: "use",
  });
  expect(authorize).toHaveBeenCalledTimes(1);
  expect(authorize).toHaveBeenCalledWith({
    subject: { type, id }, resource: { type: "agent", id: "example-agent" }, action: "use",
  }, expect.any(Object));
});

it("denies invocation without a channel assignment", async () => {
  jest.mocked(checkUniversalRebacRelationship).mockResolvedValueOnce({ allowed: false });
  const response = await request(slack);
  expect(await response.json()).toMatchObject({ data: { allowed: false, reason: "missing_channel_grant" } });
  expect(authorize).not.toHaveBeenCalled();
});

it("denies invocation when the channel is assigned but the execution identity lacks agent use", async () => {
  jest.mocked(authorize).mockResolvedValueOnce({
    decision: "DENY", reason: "POLICY_DENY",
  } as Awaited<ReturnType<typeof authorize>>);
  const response = await request(slack);
  expect(await response.json()).toMatchObject({
    data: { allowed: false, channel_allowed: true, reason: "agent_access_denied" },
  });
});

it("scopes Webex invocation to the active bot installation and space", async () => {
  jest.mocked(validateBearerJWT).mockResolvedValueOnce({ ...human, authorizedParty: "example-webex-bot" });
  jest.mocked(requireAvailableWebexBotPolicy).mockResolvedValueOnce({
    id: "primary", name: "Primary", available: true,
    spaces: { accessMode: "allowlist", defaultTeamSlug: null, defaultAgentId: null },
    directMessages: { accessMode: "disabled", defaultAgentId: null },
  });
  const response = await request(webex, "Bearer test-token", webexCredential);

  expect(await response.json()).toMatchObject({ data: { allowed: true, space_allowed: true } });
  expect(requireAvailableWebexBotPolicy).toHaveBeenCalledWith("primary");
  expect(checkUniversalRebacRelationship).toHaveBeenCalledWith({
    subject: { type: "webex_bot_installation", id: "primary--example-workspace--example-space" },
    resource: { type: "agent", id: "example-agent" },
    action: "use",
  });
});
