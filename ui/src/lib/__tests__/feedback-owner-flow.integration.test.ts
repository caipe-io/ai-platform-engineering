/** @jest-environment node */

import { createHash, createHmac, randomUUID } from "node:crypto";
import { MongoClient, type Db } from "mongodb";
import { NextRequest } from "next/server";

import { POST as feedback } from "@/app/api/feedback/route";
import { GET as inbox, POST as decide } from "@/app/api/dynamic-agents/suggestions/route";
import { runNotificationDeliveriesOnce } from "@/lib/notifications/delivery.server";
import { replaceSlackChannelAgentRoutes } from "@/lib/rbac/slack-channel-route-store";
import { replaceWebexSpaceAgentRoutes } from "@/lib/rbac/webex-space-route-store";

let mockDb: Db;
const secret = "example-signing-key-".repeat(3);
const mockToken = "example-user-token";
let mockSource: "web" | "webex" | "slack";
const mockAfter = jest.fn();
const mockSession = { sub: "owner", authMethod: "session", isAuthorized: true };
jest.mock("langfuse", () => ({ Langfuse: jest.fn(() => ({ score: jest.fn(), flushAsync: jest.fn() })) }));
jest.mock("next/server", () => ({ ...jest.requireActual("next/server"), after: (fn: unknown) => mockAfter(fn) }));
jest.mock("@/lib/mongodb", () => ({ getCollection: async (name: string) => mockDb.collection(name), isMongoDBConfigured: true }));
jest.mock("@/lib/api-middleware", () => ({
  ...jest.requireActual("@/lib/api-middleware"),
  requireRbacPermission: async () => undefined,
  getAuthFromBearerOrSession: async () => ({ session: mockSession, user: { email: "owner@example.test" } }),
}));
jest.mock("@/app/api/v1/chat/_stream-auth", () => ({
  authenticateChatStreamRequest: async () => mockSource !== "slack" ? {
    subject: "user", email: "user@example.test", isServiceAccount: false, userContextHeader: "context",
    bearerToken: mockToken, authenticatedUser: { user: { email: "user@example.test" }, session: {
      sub: "user", authMethod: mockSource === "web" ? "session" : "bearer", isAuthorized: true,
      authorizedParty: mockSource === "webex" ? "example-webex-bot" : undefined,
    } },
  } : ({
    subject: "bot", isServiceAccount: true, userContextHeader: "context", bearerToken: "example-token",
    authenticatedUser: { session: { authMethod: "bearer", isServiceAccount: true, serviceAccountClientId: "example-bot" } },
  }),
}));
jest.mock("@/lib/rbac/openfga", () => ({ readOpenFgaTuples: async ({ tuple }: { tuple: unknown }) => ({ tuples: [{ key: tuple }] }) }));
jest.mock("@/lib/rbac/resource-authz", () => ({ requireAgentPermission: async () => undefined }));
jest.mock("@/lib/webex-bot-admin", () => ({ callWebexBotAdmin: async () => null }));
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

function webexRequest(direct: boolean, routedAgentId = "example", signedAgentId = routedAgentId, vote?: Record<string, string>) {
  const body = {
    source: "webex", ...(vote ?? { feedbackType: "dislike", value: "thread_correction", reason: "Always include units." }),
    agentId: routedAgentId, channelId: "space", workspaceId: "primary", botId: "bot", threadTs: "root", messageId: "event",
  };
  const request = post("/api/feedback", body);
  const proof = Buffer.from(JSON.stringify({
    version: 1, client: "webex", kind: direct ? "direct" : "group", iat: Math.floor(Date.now() / 1000),
    method: "POST", path: "/api/feedback", roomId: "room", spaceId: "space", botId: "bot", threadId: "root",
    conversationId: "webex:bot:space:root", agentId: signedAgentId,
    tokenHash: createHash("sha256").update(mockToken).digest("hex"),
    bodyHash: createHash("sha256").update(JSON.stringify(body)).digest("hex"),
  })).toString("base64url");
  request.headers.set("x-caipe-webex-context", proof);
  request.headers.set("x-caipe-webex-signature", createHmac("sha256", secret).update("caipe.webex.assistant.v1\n" + proof).digest("hex"));
  return request;
}

const run = process.env.NOTIFICATIONS_MONGO_TEST === "1" ? describe : describe.skip;
run("Chat suggestion lifecycle with MongoDB", () => {
  let client: MongoClient;
  const env = process.env;
  beforeAll(async () => {
    process.env = { ...env, NEXTAUTH_URL: origin, KEYCLOAK_BOT_CLIENT_ID: "example-bot", SLACK_WORKSPACE_ALIAS: "primary",
      CAIPE_PLATFORM_MCP_ENABLED: "true", KEYCLOAK_WEBEX_BOT_CLIENT_ID: "example-webex-bot",
      WEBEX_WORKSPACE_ALIAS: "primary", WEBEX_LINK_HMAC_SECRET: secret };
    client = new MongoClient(process.env.NOTIFICATIONS_MONGODB_URI ?? "mongodb://127.0.0.1:27017");
    await client.connect();
  });
  beforeEach(async () => {
    mockAfter.mockClear();
    mockDb = client.db(`suggestion_test_${randomUUID()}`);
    await mockDb.collection("users").insertOne({ keycloak_sub: "owner", email: "owner@example.test" });
    await mockDb.collection<{ _id: string } & Record<string, unknown>>("dynamic_agents").insertOne({
      _id: "example", owner_subject: "owner", name: "Example", system_prompt: "Help users.",
    });
  });
  afterEach(async () => { await mockDb?.dropDatabase(); });
  afterAll(async () => {
    process.env = env;
    await client.close();
  });

  async function readNotification() {
    expect(mockAfter).toHaveBeenCalledTimes(1);
    await mockAfter.mock.calls[0][0]();
    await runNotificationDeliveriesOnce();
    const notices = await mockDb.collection("in_app_notifications").find({ recipient_user_subjects: "owner" }).toArray();
    expect(notices).toHaveLength(1);
    expect(JSON.stringify(notices)).not.toContain("Always include units.");
    const endpoint = "/api" + notices[0].href;
    const read = await inbox(new NextRequest(origin + endpoint), undefined);
    const [item] = (await read.json()).data;
    expect(item).toMatchObject({ agentId: "example", instruction: "Include units.", correction: "Always include units." });
    return { item, endpoint };
  }

  it("turns a verified chat correction into a private proposal, leaving the current prompt intact", async () => {
    mockSource = "web";
    await mockDb.collection<{ _id: string } & Record<string, unknown>>("conversations").insertOne({
      _id: "chat", client_type: "webui", owner_subject: "user", owner_id: "user@example.test",
      participants: [{ type: "agent", id: "example" }],
    });
    await mockDb.collection("messages").insertOne({
      conversation_id: "chat", message_id: "reply", role: "assistant", metadata: { source: "web", is_final: true },
    });
    const rate = (extra: object) => feedback(post("/api/feedback", {
      conversationId: "chat", messageId: "reply", agentId: "untrusted", feedbackType: "dislike", reason: "Other", ...extra,
    }));
    await rate({});
    await rate({ additionalFeedback: "Ticket details" });
    await rate({ correctionText: "Always include units.", feedbackType: "like" });
    await rate({ correctionText: "Always include units.", messageId: "missing" });
    expect(mockAfter).not.toHaveBeenCalled();
    const correction = { correctionText: "Always include units.", additionalFeedback: "Always include units." };
    expect(await (await rate(correction)).json()).toMatchObject({ success: true, suggestionQueued: true });
    await rate(correction);
    expect(await mockDb.collection("feedback").countDocuments({ comment: /Always include units/ })).toBe(0);
    expect(await mockDb.collection("agent_suggestions").countDocuments({ correction: correction.correctionText })).toBe(1);
    const { item, endpoint } = await readNotification();
    expect(item.source).toBe("web");
    expect(item.channelId).toBeUndefined();
    const submit = (action: string) => decide(post(endpoint, {
      id: item.id, revision: item.revision, instruction: "Use units.", action,
    }), undefined);
    expect((await submit("apply_channel")).status).toBe(400);
    const response = await submit("propose_global");
    const { data } = await response.json();
    expect(data.changeId).toEqual(expect.any(String));
    // Simulate losing the final acknowledgement after Mongo accepts the proposal.
    await mockDb.collection<{ _id: string; status: string }>("agent_suggestions")
      .updateOne({ _id: item.id }, { $set: { status: "pending" } });
    expect(await (await submit("propose_global")).json()).toMatchObject({ success: true, data: { changeId: data.changeId } });
    expect(await mockDb.collection("platform_changes").countDocuments()).toBe(1);
    expect((await mockDb.collection("dynamic_agents").findOne({}))?.system_prompt).toBe("Help users.");
  });

  it.each([true, false])("binds a vote to a saved Webex answer and replaces it (direct=%s)", async direct => {
    mockSource = "webex";
    await mockDb.collection<{ _id: string } & Record<string, unknown>>("conversations").insertOne({
      _id: "chat", client_type: "webex", idempotency_key: "webex:bot:space:root", owner_subject: "user",
      participants: [{ type: "agent", id: "example" }], metadata: {
        webex_bot_id: "bot", webex_room_id: "room", webex_space_id: "space", webex_message_id: "root", webex_is_direct: direct,
      },
    });
    if (!direct) await mockDb.collection("webex_space_team_mappings").insertOne({
      bot_id: "bot", webex_workspace_id: "primary", webex_space_id: "space", team_slug: "primary",
    });
    const like = { feedbackType: "like", value: "thumbs_up", category: "accurate" };
    const send = (vote: Record<string, string>) => feedback(webexRequest(direct, "example", "example", vote));
    const replies = mockDb.collection("messages");
    await replies.insertOne({
      conversation_id: "chat", role: "assistant", message_id: "webex-chat-other-assistant", metadata: {
        source: "webex", webex_space_id: "space", webex_room_id: "room", webex_thread_parent_id: "root",
        webex_is_direct: direct, webex_message_id: "other", is_final: true,
      },
    });
    expect((await send(like)).status).toBe(404);
    await replies.updateOne({}, { $set: { message_id: "webex-chat-event-assistant", "metadata.webex_message_id": "event" } });
    expect((await send({ ...like, category: "invalid" })).status).toBe(400);
    expect((await send({ ...like, reason: "private" })).status).toBe(400);
    expect((await send({ ...like, value: "thumbs_down" })).status).toBe(400);
    expect((await feedback(webexRequest(direct, "secondary", "secondary", like))).status).toBe(403);
    for (const vote of [like, like, { feedbackType: "dislike", value: "thumbs_down" }]) {
      expect(await (await send(vote)).json()).toMatchObject({ success: true, feedbackSaved: true, suggestionQueued: false });
    }
    expect(await mockDb.collection("feedback").find().toArray()).toEqual([expect.objectContaining({
      message_id: "webex-chat-event-assistant", user_id: "user", value: "thumbs_down", category: null,
    })]);
    expect(await mockDb.collection("agent_suggestions").countDocuments()).toBe(0);
    expect(mockAfter).not.toHaveBeenCalled();
  });

  it.each([true, false])("requires signed Webex feedback and restricts the owner action (direct=%s)", async direct => {
    mockSource = "webex";
    const threads = mockDb.collection<{ _id: string } & Record<string, unknown>>("conversations");
    await threads.insertOne({
      _id: "chat", client_type: "webex", idempotency_key: "webex:bot:space:root", owner_subject: "another-user",
      participants: [{ type: "agent", id: "example" }], metadata: {
        webex_bot_id: "bot", webex_room_id: "room", webex_space_id: "space", webex_message_id: "root", webex_is_direct: direct,
      },
    });
    await mockDb.collection("messages").insertOne({
      conversation_id: "chat", role: "assistant", metadata: {
        source: "webex", webex_space_id: "space", webex_room_id: "room", webex_thread_parent_id: "root",
        webex_is_direct: direct, is_final: true,
      },
    });
    const submit = () => feedback(webexRequest(direct, "secondary"));
    const unsigned = webexRequest(direct);
    unsigned.headers.delete("x-caipe-webex-signature");
    expect((await feedback(unsigned)).status).toBe(403);
    expect((await submit()).status).toBe(403);
    expect(await mockDb.collection("feedback").countDocuments()).toBe(0);
    if (direct) {
      await threads.updateOne({ _id: "chat" }, { $set: { owner_subject: "user" } });
    } else {
      await mockDb.collection("webex_space_team_mappings").insertOne({
        bot_id: "bot", webex_workspace_id: "primary", webex_space_id: "space", team_slug: "primary",
      });
      await replaceWebexSpaceAgentRoutes("primary", "space", "bot", [{
        workspace_id: "primary", space_id: "space", agent_id: "secondary", feedback_suggestions: true,
      }], "admin");
      expect(await (await submit()).json()).toMatchObject({ success: true, suggestionQueued: false });
      expect(await mockDb.collection("agent_suggestions").countDocuments()).toBe(0);
      await replaceWebexSpaceAgentRoutes("primary", "space", "bot", [{
        workspace_id: "primary", space_id: "space", agent_id: "example", feedback_suggestions: true,
      }], "admin");
    }
    expect((await feedback(webexRequest(direct, "secondary", "example"))).status).toBe(403);
    expect(await (await submit()).json()).toMatchObject({ success: true, suggestionQueued: true });
    await feedback(webexRequest(direct));
    expect(await mockDb.collection("feedback").countDocuments({ user_id: "user", source: "webex", webex_is_direct: direct })).toBe(1);
    const { item, endpoint } = await readNotification();
    expect(item).toMatchObject({ source: "webex", agentId: "example" });
    expect(item.channelId).toBe(direct ? undefined : "space");
    const response = await decide(post(endpoint, {
      id: item.id, revision: item.revision, instruction: "Use units.", action: "apply_channel",
    }), undefined);
    expect(response.status).toBe(direct ? 400 : 200);
    const route = await mockDb.collection("webex_space_agent_routes").findOne({ bot_id: "bot", space_id: "space" });
    expect(route?.channel_instructions).toBe(direct ? undefined : "Use units.");
    expect(await mockDb.collection("platform_changes").countDocuments()).toBe(0);
  });

  it("queues a correction, notifies the owner and applies the edited guidance to one binding", async () => {
    mockSource = "slack";
    const binding = {
      workspace_id: "primary", channel_id: "CEXAMPLE", agent_id: "example", feedback_suggestions: true,
      execution_identity: { mode: "service_account" as const, service_account_sub: "service" },
    };
    await replaceSlackChannelAgentRoutes("primary", "CEXAMPLE", [binding], "admin");
    await mockDb.collection("service_accounts").insertOne({ sa_sub: "service", status: "active" });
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
