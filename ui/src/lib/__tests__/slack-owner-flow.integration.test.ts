/** @jest-environment node */

import { randomUUID } from "node:crypto";
import { MongoClient, type Db } from "mongodb";
import { NextRequest } from "next/server";

import { POST as feedback } from "@/app/api/feedback/route";
import { GET as inbox, POST as decide } from "@/app/api/dynamic-agents/suggestions/route";
import { runNotificationDeliveriesOnce } from "@/lib/notifications/delivery.server";
import { replaceSlackChannelAgentRoutes } from "@/lib/rbac/slack-channel-route-store";

let mockDb: Db;
const mockAfter = jest.fn();
const mockSession = { sub: "owner", authMethod: "session", isAuthorized: true };
jest.mock("langfuse", () => ({ Langfuse: jest.fn(() => ({ score: jest.fn(), flushAsync: jest.fn() })) }));
jest.mock("next/server", () => ({ ...jest.requireActual("next/server"), after: (fn: unknown) => mockAfter(fn) }));
jest.mock("@/lib/mongodb", () => ({ getCollection: async (name: string) => mockDb.collection(name), isMongoDBConfigured: true }));
jest.mock("@/lib/api-middleware", () => ({
  ...jest.requireActual("@/lib/api-middleware"),
  getAuthFromBearerOrSession: async () => ({ session: mockSession, user: { email: "owner@example.test" } }),
}));
jest.mock("@/app/api/v1/chat/_stream-auth", () => ({
  authenticateChatStreamRequest: async () => ({
    subject: "bot", isServiceAccount: true, userContextHeader: "context", bearerToken: "example-token",
    authenticatedUser: { session: { authMethod: "bearer", isServiceAccount: true, serviceAccountClientId: "example-bot" } },
  }),
}));
jest.mock("@/lib/rbac/openfga", () => ({ readOpenFgaTuples: async () => ({ tuples: [{}] }) }));
jest.mock("@/lib/rbac/resource-authz", () => ({ requireAgentPermission: async () => undefined }));
jest.mock("@/lib/slack-bot-admin", () => ({ callSlackBotAdmin: async () => null }));
jest.mock("@/lib/server/platform-llm.server", () => ({ resolveLlmModel: async () => ({ id: "example", provider: "example" }) }));
jest.mock("@/lib/server/assistant-suggest-da", () => ({
  fetchAssistantSuggest: async () => ({ ok: true, content: "Include units." }),
}));

const origin = "https://example.test";
function post(path: string, body: object) {
  return new NextRequest(origin + path, {
    method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(body),
  });
}

const run = process.env.NOTIFICATIONS_MONGO_TEST === "1" ? describe : describe.skip;
run("Slack suggestion lifecycle with MongoDB", () => {
  let client: MongoClient;
  const env = process.env;
  beforeAll(async () => {
    process.env = { ...env, NEXTAUTH_URL: origin, KEYCLOAK_BOT_CLIENT_ID: "example-bot", SLACK_WORKSPACE_ALIAS: "primary" };
    client = new MongoClient(process.env.NOTIFICATIONS_MONGODB_URI ?? "mongodb://127.0.0.1:27017");
    await client.connect();
    mockDb = client.db(`suggestion_test_${randomUUID()}`);
  });
  afterAll(async () => {
    process.env = env;
    await mockDb?.dropDatabase();
    await client.close();
  });

  it("queues a correction, notifies the owner and applies the edited guidance to one binding", async () => {
    const binding = {
      workspace_id: "primary", channel_id: "CEXAMPLE", agent_id: "example", feedback_suggestions: true,
      execution_identity: { mode: "service_account" as const, service_account_sub: "service" },
    };
    await replaceSlackChannelAgentRoutes("primary", "CEXAMPLE", [binding], "admin");
    await mockDb.collection("users").insertOne({ keycloak_sub: "owner", email: "owner@example.test" });
    await mockDb.collection("service_accounts").insertOne({ sa_sub: "service", status: "active" });
    await mockDb.collection<{_id: string; owner_subject: string; name: string; system_prompt: string}>("dynamic_agents").insertOne({
      _id: "example", owner_subject: "owner", name: "Example", system_prompt: "Help users.",
    });
    await mockDb.collection<{_id: string} & Record<string, unknown>>("conversations").insertOne({
      _id: "thread", client_type: "slack", created_by_service_account: "service", idempotency_key: "100.01",
      participants: [{ type: "agent", id: "example" }],
      metadata: { channel_id: "CEXAMPLE", thread_ts: "100.01", channel_type: "channel", workspace_id: "primary" },
    });
    const response = await feedback(post("/api/feedback", {
      source: "slack", workspaceId: "primary", channelId: "CEXAMPLE", threadTs: "100.01", messageId: "100.02",
      agentId: "example", userId: "UOTHER", feedbackType: "dislike", value: "wrong_answer", reason: "Missing units.",
    }));
    expect(await response.json()).toMatchObject({ success: true, suggestionQueued: true });
    await mockAfter.mock.calls[0][0]();
    await runNotificationDeliveriesOnce();
    const notice = await mockDb.collection("in_app_notifications").findOne({ recipient_user_subjects: "owner" });
    expect(notice?.href).toContain("/dynamic-agents/suggestions?");
    const endpoint = "/api" + notice?.href;
    const read = await inbox(new NextRequest(origin + endpoint), undefined);
    const [item] = (await read.json()).data;
    expect(item.instruction).toEqual("Include units.");
    const accept = () => decide(post(endpoint, {
      id: item.id, revision: item.revision, instruction: "Include measurement units.", action: "apply_channel",
    }), undefined);
    expect((await accept()).status).toBe(200);
    expect((await accept()).status).toBe(409);
    const saved = await mockDb.collection("slack_channel_agent_routes").findOne({ agent_id: "example" });
    expect(saved?.channel_instructions).toBe("Include measurement units.");
    expect(await mockDb.collection("platform_changes").countDocuments()).toBe(0);
  });
});
