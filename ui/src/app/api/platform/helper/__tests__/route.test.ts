/** @jest-environment node */
import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";

import { ApiError } from "@/lib/api-error";
import { formatAgUiSseFrame } from "@/lib/agui-sse-format";
import { GET as GET_HISTORY } from "../history/route";
import { GET as GET_THREAD } from "../history/[id]/route";
import { POST } from "../route";

const mockAuth = jest.fn();
const mockAfter = jest.fn();
const mockEnable = jest.fn();
const mockInsert = jest.fn();
const mockUpdate = jest.fn();
const mockFind = jest.fn();
const mockFindFirstTurn = jest.fn();
const mockAggregate = jest.fn();
const mockHistoryRows = jest.fn();
const mockHistoryPage = jest.fn();
const mockProxy = jest.fn();
const mockConsume = jest.fn();
const mockPlatformSettings = jest.fn();
const mockGenerateTitle = jest.fn();
const mockReadPlatformChange = jest.fn();
const mockReadPlatformLlm = jest.fn();
const model = { id: "example-model", provider: "example-provider" };
const thread = "df170117-3888-41e4-a60d-55494a769779";
const turn = "turn-12345678-example";
const changeId = "chg_00112233-4455-4677-8899-aabbccddeeff";
const reviewPath = `/platform/changes/${changeId}`;
const bearer = "test-bearer-value";

jest.mock("next/server", () => ({
  ...jest.requireActual("next/server"),
  after: (callback: () => Promise<void>) => mockAfter(callback),
}));
jest.mock("@/lib/api-middleware", () => ({
  ApiError: jest.requireActual("@/lib/api-error").ApiError,
  getAuthFromBearerOrSession: (request: unknown) => mockAuth(request),
  withErrorHandler: (handler: (request: NextRequest, context: unknown) => Promise<Response>) =>
    async (request: NextRequest, context: unknown) => {
      try {
        return await handler(request, context);
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        return NextResponse.json({ error: error.message }, { status: error.statusCode });
      }
    },
}));
jest.mock("@/lib/da-proxy", () => ({
  ...jest.requireActual("@/lib/da-proxy"),
  getDynamicAgentsConfig: () => ({ dynamicAgentsUrl: "https://runtime.example.test" }),
  proxySSEStream: (...args: unknown[]) => mockProxy(...args),
}));
jest.mock("@/lib/mongodb", () => ({
  getCollection: (collection: string) => ({
    findOne: (filter: unknown, options: unknown) => collection === "platform_helper_history"
      ? mockFindFirstTurn(filter, options) : mockPlatformSettings(collection, filter, options),
    insertOne: (doc: unknown) => mockInsert(collection, doc),
    updateOne: (...args: unknown[]) => mockUpdate(collection, ...args),
    find: (query: unknown) => ({ sort: () => ({ toArray: () => mockFind(collection, query) }) }),
    aggregate: (pipeline: unknown) => ({ toArray: () => mockAggregate(collection, pipeline) }),
  }),
}));
jest.mock("@/lib/platform-helper-lifecycle.server", () => ({
  ...jest.requireActual("@/lib/platform-helper-lifecycle.server"),
  archiveInactiveHelperConversations: async () => {},
  assertActiveHelperConversation: async (subject: string) => {
    if (subject !== "test-user") throw new ApiError("Helper conversation not found.", 404);
  },
  helperConversationCollection: async () => ({
    find: (filter: unknown) => ({ sort: () => ({ skip: (skip: number) => ({ limit: (limit: number) => ({
      toArray: () => { mockHistoryPage(filter, skip, limit); return mockHistoryRows(); },
    }) }) }) }),
  }),
  recordActiveHelperTurn: async (_subject: string, _id: string, _now: Date, insert: () => Promise<void>) => {
    try {
      await insert();
    } catch (error) {
      if ((error as { code?: number }).code === 11000) throw new ApiError("This helper turn has already been submitted.", 409);
      throw error;
    }
  },
  touchHelperConversation: async () => {},
}));
jest.mock("@/lib/config", () => ({ getConfig: () => "Example Console" }));
jest.mock("@/lib/platform-changes.server", () => ({
  requirePlatformMcpEnabled: () => {
    if (!mockEnable()) throw new ApiError("Disabled", 404);
  },
  platformActor: (_user: unknown, session: { sub: string }) => {
    if (session.sub === "anonymous-local-dev") throw new ApiError("Sign in to use the helper.", 401);
    return { subject: session.sub };
  },
  parsePlatformResourceId: (id: string) => id,
  parsePlatformResourceKind: (kind: string) => kind,
  readPlatformChange: (...args: unknown[]) => mockReadPlatformChange(...args),
}));
jest.mock("@/lib/server/ai-assist-rate-limit", () => ({ consume: (...args: unknown[]) => mockConsume(...args) }));
jest.mock("@/lib/server/conversation-title.server", () => ({
  generateConversationTitle: (...args: unknown[]) => mockGenerateTitle(...args),
}));
jest.mock("@/lib/server/platform-llm.server", () => ({ readPlatformLlm: () => mockReadPlatformLlm() }));

const user = { email: "test-user@example.test", role: "user" };
const session = { sub: "test-user", authMethod: "session", accessToken: bearer };

function ask(extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return POST(new NextRequest("https://example.test/api/platform/helper", {
    method: "POST",
    headers: { Origin: "https://example.test", "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ message: "Show agent options.", conversation_id: thread, turn_id: turn, ...extra }),
  }), undefined);
}

function streamFrames(frames: [string, Record<string, unknown>][]) {
  const needsStart = frames.some(([type]) => type === "RUN_FINISHED") && !frames.some(([type]) => type === "RUN_STARTED");
  const payload = new TextEncoder().encode((needsStart ? formatAgUiSseFrame("RUN_STARTED", {}) : "") +
    frames.map(([type, data]) => formatAgUiSseFrame(type, data)).join(""));
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(payload.slice(0, 23));
      controller.enqueue(payload.slice(23));
      controller.close();
    },
  }), { headers: { "Content-Type": "text/event-stream" } });
}

function insertedHistoryTurn() {
  return mockInsert.mock.calls.find(([collection]) => collection === "platform_helper_history")?.[1];
}

const originalEnv = process.env;
beforeEach(() => {
  jest.resetAllMocks();
  process.env = { ...originalEnv, CAIPE_PLATFORM_MCP_ENABLED: "true", NEXTAUTH_URL: "https://example.test", CAIPE_UNSAFE_RBAC_BYPASS: "false" };
  mockEnable.mockReturnValue(true);
  mockPlatformSettings.mockResolvedValue(null);
  mockAuth.mockResolvedValue({ user, session });
  mockConsume.mockReturnValue({ allowed: true });
  mockProxy.mockResolvedValue(streamFrames([["RUN_FINISHED", { threadId: "private-thread" }]]));
  mockFind.mockResolvedValue([]);
  mockAggregate.mockImplementation(async () => mockHistoryRows());
  mockHistoryRows.mockResolvedValue([]);
  mockUpdate.mockResolvedValue({ matchedCount: 1 });
  mockFindFirstTurn.mockResolvedValue(null);
  mockGenerateTitle.mockResolvedValue("Review agent options");
  mockReadPlatformLlm.mockResolvedValue(model);
});
afterEach(() => { process.env = originalEnv; });

it("denies messages and history after an admin disables the helper", async () => {
  mockPlatformSettings.mockResolvedValue({ platform_helper_enabled: false });
  expect((await ask()).status).toBe(404);
  expect((await GET_HISTORY(historyRequest(), undefined)).status).toBe(404);
  const context = { params: Promise.resolve({ id: thread }) };
  expect((await GET_THREAD(historyRequest(`/${thread}`), context)).status).toBe(404);
  expect(mockProxy).not.toHaveBeenCalled();
  expect(mockFind).not.toHaveBeenCalled();
  expect(mockAggregate).not.toHaveBeenCalled();
  expect(mockAfter).not.toHaveBeenCalled();

  mockPlatformSettings.mockResolvedValue({ platform_helper_enabled: true });
  expect((await ask()).status).toBe(200);
  expect((await GET_HISTORY(historyRequest(), undefined)).status).toBe(200);
});

it("fails closed when the helper platform setting is unreadable", async () => {
  mockPlatformSettings.mockRejectedValue(new Error("DB unreachable"));
  expect((await ask()).status).toBe(503);
  expect(mockProxy).not.toHaveBeenCalled();
});

it("requires an explicitly selected platform model before admitting a Helper turn", async () => {
  mockReadPlatformLlm.mockResolvedValue(null);
  const response = await ask({ model: { id: "ignored-example", provider: "example-provider" } });
  expect(response.status).toBe(503);
  expect((await response.json()).error).toContain("The Helper needs a Platform LLM.");
  expect(mockInsert).not.toHaveBeenCalled();
  expect(mockProxy).not.toHaveBeenCalled();
  expect(mockAfter).not.toHaveBeenCalled();
});

it("ignores retired collection settings and keeps current page tool frames out of history and SSE", async () => {
  const selection = { id: "private-collection", created_at: "2026-01-01T00:00:00.000Z" };
  mockPlatformSettings.mockResolvedValue({
    platform_helper_enabled: true, platform_helper_knowledge: selection,
  });
  mockProxy.mockResolvedValue(streamFrames([
    ["TOOL_CALL_START", { toolCallId: "page-lookup", toolCallName: "describe_current_page" }],
    ["TOOL_CALL_ARGS", { toolCallId: "page-lookup", delta: "{}" }],
    ["TOOL_CALL_RESULT", { tool_call_id: "page-lookup", content: "private page details" }],
    ["TEXT_MESSAGE_CONTENT", { messageId: "reply", delta: "Summary with a cited source." }],
    ["TEXT_MESSAGE_END", { messageId: "reply" }],
    ["RUN_FINISHED", { threadId: "private-thread" }],
  ]));
  const response = await ask({ page_id: "/workflows", knowledge_collection: { id: "other", created_at: "spoof" } });
  expect(mockInsert).toHaveBeenCalledWith("platform_helper_turn_tickets", expect.objectContaining({
    page_id: "/workflows", page_queries: 0,
  }));
  const ticketDoc = mockInsert.mock.calls.find(([collection]) => collection === "platform_helper_turn_tickets")?.[1];
  expect(ticketDoc).not.toHaveProperty("knowledge_collection");
  expect(ticketDoc).not.toHaveProperty("knowledge_queries");
  const frames = await response.text();
  expect(frames).toContain("Summary with a cited source.");
  expect(frames).not.toMatch(/page-lookup|private page details/);
  expect(JSON.stringify(mockUpdate.mock.calls)).not.toContain("private page details");
  expect(frames).not.toContain("private page details");
  expect(JSON.stringify(mockUpdate.mock.calls)).not.toContain("private page details");
});

it("admits a sanitized turn, bound to the same browser bearer and platform-selected model", async () => {
  const focus = { kind: "agent", resource_id: "example-agent" };
  const response = await ask({
    message: "api_key=private-key-value",
    page_id: "/dynamic-agents",
    focused_resource: focus,
    model: { id: "ignored-client-model" },
    agent_id: "ignored-client-agent",
    config_override: { system_prompt: "ignored override" },
    navigation_targets: [{ id: "other", href: "https://example.org/" }],
  });
  expect(response.status).toBe(200);
  const payload = await response.text();
  expect(mockConsume).toHaveBeenCalledWith("test-user", "platform-helper");
  const [url, body, auth, label, options] = mockProxy.mock.calls[0];
  const token = JSON.parse(body).ticket;
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  expect(token).toMatch(/^[a-f0-9]{64}$/);
  expect(mockInsert).toHaveBeenCalledWith("platform_helper_turn_tickets", {
    _id: hash(token),
    bearer_hash: hash(bearer),
    subject: "test-user",
    model,
    app_name: "Example Console",
    message: "api_key=[redacted]",
    conversation_id: thread,
    turn_id: turn,
    navigation_targets: expect.arrayContaining([
      expect.objectContaining({ id: "rag-collections", href: "/knowledge-bases/collections" }),
    ]),
    current_page: "Agents", page_id: "/dynamic-agents", page_queries: 0,
    focused_resource: focus,
    expires_at: expect.any(Date),
  });
  expect(JSON.stringify(mockInsert.mock.calls)).not.toContain("example.org");
  expect(mockInsert).toHaveBeenCalledWith("platform_helper_history", {
    _id: expect.any(String), subject: session.sub, conversation_id: thread, turn_id: turn,
    message: "api_key=[redacted]", created_at: expect.any(Date), updated_at: expect.any(Date), lifecycle_managed: true,
  });
  expect(url).toBe("https://runtime.example.test/api/v1/chat/platform-helper/stream");
  expect(auth).toEqual({ bearerToken: bearer, platformMcpChat: true });
  expect(label).toBe("[platform helper]");
  expect(options).toEqual({ signal: expect.any(AbortSignal), redirect: "error" });
  expect(payload).not.toContain("private-thread");
});

it("writes only the canonical label for a general page", async () => {
  expect((await ask({
    page_id: "/knowledge-bases/search",
    current_page: "example injected label",
    pathname: "/knowledge-bases/search?token=example-secret",
  })).status).toBe(200);
  const ticket = mockInsert.mock.calls.find(([collection]) => collection === "platform_helper_turn_tickets")?.[1];
  expect(ticket).toHaveProperty("current_page", "Knowledge Bases / Search");
  expect(ticket).toHaveProperty("page_id", "/knowledge-bases/search");
  expect(ticket).not.toHaveProperty("focused_resource");
  expect(JSON.stringify(ticket)).not.toMatch(/example injected label|example-secret/);
});

it("forwards only safe visible-chat issue codes and server names on a conversation page", async () => {
  const issues = [
    { code: "mcp_server_unavailable", server_name: "example-service", raw: "Example private text" },
    { code: "mcp_server_starting", server_name: bearer },
    { code: "chat_warning", server_name: "ignored-service", transcript: "Example private transcript" },
    { code: "made-up-error", message: "Example forged instructions" },
  ];
  await (await ask({ page_id: "/chat/[uuid]", chat_issues: issues })).text();
  expect(mockInsert).toHaveBeenCalledWith("platform_helper_turn_tickets", expect.objectContaining({
    chat_issues: [
      { code: "mcp_server_unavailable", server_name: "example-service" },
      { code: "mcp_server_starting" },
      { code: "chat_warning" },
    ],
  }));
  expect(insertedHistoryTurn()).not.toHaveProperty("chat_issues");

  mockInsert.mockClear();
  mockProxy.mockResolvedValueOnce(streamFrames([["RUN_FINISHED", {}]]));
  expect((await ask({ page_id: "/settings/notifications", chat_issues: issues })).status).toBe(200);
  expect(mockInsert.mock.calls[0][1]).not.toHaveProperty("chat_issues");
});

it("ignores unrecognized page IDs and credentials supplied as resource focus", async () => {
  expect((await ask({
    page_id: "/chat/example-secret?token=example-secret",
    current_page: "example injected label",
    focused_resource: { kind: "agent", resource_id: bearer },
  })).status).toBe(200);
  const ticket = mockInsert.mock.calls.find(([collection]) => collection === "platform_helper_turn_tickets")?.[1];
  expect(ticket).not.toHaveProperty("current_page");
  expect(ticket).not.toHaveProperty("focused_resource");
  expect(JSON.stringify(ticket)).not.toMatch(/example injected label|example-secret/);
});

it("keeps a corrected proposal ID for inline review while screening chunked model text", async () => {
  mockProxy.mockResolvedValue(streamFrames([
    ["RUN_STARTED", { threadId: "private-thread" }],
    ["TOOL_CALL_START", { toolCallId: "initial", toolCallName: "propose_platform_change" }],
    ["TOOL_CALL_RESULT", { tool_call_id: "initial", content: '{"error":"Provide the model ID and provider.","retryable":true}' }],
    ["TOOL_CALL_END", { toolCallId: "initial" }],
    ["TOOL_CALL_START", { toolCallId: "tool", toolCallName: "propose_platform_change" }],
    ["TOOL_CALL_ARGS", { toolCallId: "tool", delta: JSON.stringify({ password: "private-value" }) }],
    ["TOOL_CALL_RESULT", { tool_call_id: "tool", content: JSON.stringify({
      change_id: changeId, status: "pending",
      review: { diff: { description: { after: "example-only-review" } } },
    }) }],
    ["TOOL_CALL_END", { toolCallId: "tool" }],
    ["TEXT_MESSAGE_START", { messageId: "message" }],
    ["TEXT_MESSAGE_CONTENT", { messageId: "message", delta: "Ready. client_" }],
    ["TEXT_MESSAGE_CONTENT", { messageId: "message", delta: "secret=private-value" }],
    ["TEXT_MESSAGE_END", { messageId: "message" }],
    ["RUN_FINISHED", { threadId: "private-thread" }],
  ]));
  const payload = await (await ask()).text();
  expect(payload).toContain("event: TOOL_CALL_START");
  expect(payload).toContain(changeId);
  expect(payload).not.toContain(reviewPath);
  expect(payload).toContain("Ready. client_secret=[redacted]");
  expect(payload).not.toContain("private-value");
  expect(payload).not.toContain("example-only-review");
  expect(payload).not.toContain("private-thread");
  expect(mockUpdate).toHaveBeenCalledWith("platform_helper_history", expect.objectContaining({
    subject: session.sub, conversation_id: thread, reply: { $exists: false },
  }), { $set: {
    reply: { content: "Ready. client_secret=[redacted]", changeIds: [changeId] },
    updated_at: expect.any(Date),
  } });
});

it("reports the tool's reason instead of announcing a diff that was not created", async () => {
  const error = "The platform rejected the model selection. Use its ID and provider.";
  mockProxy.mockResolvedValue(streamFrames([
    ["RUN_STARTED", {}],
    ["TOOL_CALL_START", { toolCallId: "first", toolCallName: "propose_platform_change" }],
    ["TOOL_CALL_RESULT", { tool_call_id: "first", content: JSON.stringify({ error, change_id: changeId, status: "failed" }) }],
    ["TOOL_CALL_END", { toolCallId: "first" }],
    ["TOOL_CALL_START", { toolCallId: "next", toolCallName: "propose_platform_change" }],
    ["TOOL_CALL_RESULT", { tool_call_id: "next", content: JSON.stringify({ error: "Proposal limit", skipped: true }) }],
    ["TOOL_CALL_END", { toolCallId: "next" }],
    ["TEXT_MESSAGE_START", { messageId: "answer" }],
    ["TEXT_MESSAGE_CONTENT", { messageId: "answer", delta: "I’ve prepared the proposal. Please review the card." }],
    ["TEXT_MESSAGE_END", { messageId: "answer" }],
    ["RUN_FINISHED", {}],
  ]));
  const payload = await (await ask()).text();
  const message = `I couldn’t prepare a diff for review. ${error}`;
  expect(payload).toContain(message);
  expect(payload).not.toContain(changeId);
  expect(payload).not.toContain("Please review the card.");
  expect(mockUpdate).toHaveBeenCalledWith("platform_helper_history", expect.objectContaining({
    subject: session.sub, conversation_id: thread,
  }), { $set: { reply: { content: message }, updated_at: expect.any(Date) } });
});

it("restores an inline review pause and resumes the original turn after the authorized decision", async () => {
  const pendingReview = { changeId, interruptId: "example-interrupt" };
  const before = "I can copy the example agent.";
  mockProxy.mockResolvedValueOnce(streamFrames([
    ["TEXT_MESSAGE_CONTENT", { messageId: "before", delta: before }],
    ["TEXT_MESSAGE_END", { messageId: "before" }],
    ["TOOL_CALL_START", { toolCallId: "proposal", toolCallName: "propose_platform_change" }],
    ["TOOL_CALL_RESULT", { tool_call_id: "proposal", content: JSON.stringify({ change_id: changeId, status: "pending" }) }],
    ["TOOL_CALL_END", { toolCallId: "proposal" }],
    ["RUN_FINISHED", { outcome: "interrupt", interrupt: {
      id: pendingReview.interruptId, reason: "tool_approval",
      payload: { tool_name: "platform_change_review", tool_args: { change_id: changeId } },
    } }],
  ]));
  expect(await (await ask()).text()).toContain("example-interrupt");
  const paused = { content: before, changeIds: [changeId], pendingReview };
  expect(mockUpdate).toHaveBeenCalledWith("platform_helper_history", expect.anything(), {
    $set: { reply: paused, updated_at: expect.any(Date) },
  });
  const now = new Date();
  mockFind.mockResolvedValueOnce([{
    subject: session.sub, conversation_id: thread, turn_id: turn,
    message: "Copy the example and add a collection.", reply: paused, created_at: now, updated_at: now,
  }]);
  const history = await GET_THREAD(historyRequest(`/${thread}`), { params: Promise.resolve({ id: thread }) });
  const { messages } = await history.json();
  expect(messages[1]).toMatchObject({
    role: "assistant", metadata: { turn_id: turn, is_final: false, turn_status: "waiting_for_input" },
    stream_events: expect.arrayContaining([expect.objectContaining({
      type: "input_required",
      metadata: { type: "platform_change_review", interrupt_id: pendingReview.interruptId, change_id: changeId },
    })]),
  });

  mockInsert.mockClear();
  mockFindFirstTurn.mockResolvedValueOnce({ reply: paused });
  mockReadPlatformChange.mockResolvedValueOnce({ status: "applied" });
  mockProxy.mockResolvedValueOnce(streamFrames([
    ["TEXT_MESSAGE_CONTENT", { messageId: "checking", delta: "Checking the source." }],
    ["TEXT_MESSAGE_END", { messageId: "checking" }],
    ["TOOL_CALL_START", { toolCallId: "inspect", toolCallName: "inspect_platform_resource" }],
    ["TOOL_CALL_END", { toolCallId: "inspect" }],
    ["TEXT_MESSAGE_START", { messageId: "continued" }],
    ["TEXT_MESSAGE_CONTENT", { messageId: "continued", delta: "The agent was created." }],
    ["TEXT_MESSAGE_END", { messageId: "continued" }],
    ["RUN_FINISHED", {}],
  ]));
  expect(await (await ask({ message: undefined, resume_change_id: changeId })).text()).toContain("The agent was created.");
  expect(mockInsert).toHaveBeenCalledTimes(1);
  expect(mockInsert).toHaveBeenCalledWith("platform_helper_turn_tickets", expect.objectContaining({
    subject: session.sub, conversation_id: thread, turn_id: turn, resume_change_id: changeId,
  }));
  expect(mockInsert.mock.calls[0][1]).not.toHaveProperty("message");
  const merged = {
    content: "Checking the source.The agent was created.",
    priorPhases: [paused],
    tools: [{ call: 0, offset: 20, name: "inspect_platform_resource" }, { call: 0, offset: 20 }],
  };
  expect(mockUpdate).toHaveBeenCalledWith("platform_helper_history", {
    subject: session.sub, conversation_id: thread, turn_id: turn, "reply.pendingReview.changeId": changeId,
  }, { $set: { reply: merged, updated_at: expect.any(Date) } });
  mockFind.mockResolvedValueOnce([{
    subject: session.sub, conversation_id: thread, turn_id: turn,
    message: "Copy the example and add a collection.", reply: merged, created_at: now, updated_at: now,
  }]);
  const restored = await GET_THREAD(historyRequest(`/${thread}`), { params: Promise.resolve({ id: thread }) });
  const restoredAssistant = (await restored.json()).messages[1];
  expect(restoredAssistant.stream_events).toEqual([
    expect.objectContaining({ type: "content", content: before }),
    expect.objectContaining({ type: "tool_start", toolData: expect.objectContaining({ tool_name: "propose_platform_change" }) }),
    expect.objectContaining({ type: "tool_end" }),
    expect.objectContaining({ type: "input_required", metadata: expect.objectContaining({ type: "platform_change_resumed" }) }),
    expect.objectContaining({ type: "content", content: "Checking the source." }),
    expect.objectContaining({ type: "tool_start", toolData: expect.objectContaining({ tool_name: "inspect_platform_resource" }) }),
    expect.objectContaining({ type: "tool_end" }),
    expect.objectContaining({ type: "content", content: "The agent was created." }),
  ]);
});

it.each(["platform_review_already_resumed", "runtime_error"])("closes only a missing checkpoint after a terminal decision (%s)", async code => {
  const paused = { content: "", pendingReview: { changeId, interruptId: "interrupt" } };
  mockFindFirstTurn.mockResolvedValueOnce({ reply: paused });
  mockReadPlatformChange.mockResolvedValueOnce({ status: "expired" });
  mockProxy.mockResolvedValueOnce(streamFrames([["RUN_ERROR", { code }]]));
  const result = await (await ask({ message: undefined, resume_change_id: changeId })).text();
  if (code === "runtime_error") {
    expect(result).toContain("RUN_ERROR");
    expect(result).not.toContain("RUN_FINISHED");
  } else {
    expect(result).toContain("RUN_FINISHED");
    expect(result).not.toContain("RUN_ERROR");
    expect(JSON.stringify(mockUpdate.mock.calls)).toContain("no longer paused");
  }
});

it("blocks a review resume until the matching proposal is resolved", async () => {
  const input = { message: undefined, resume_change_id: changeId };
  expect((await ask(input)).status).toBe(409);
  expect(mockReadPlatformChange).not.toHaveBeenCalled();
  mockFindFirstTurn.mockResolvedValueOnce({ reply: { content: "", pendingReview: { changeId, interruptId: "interrupt" } } });
  mockReadPlatformChange.mockResolvedValueOnce({ status: "pending" });
  expect((await ask(input)).status).toBe(409);
  expect(mockInsert).not.toHaveBeenCalled();
  expect(mockProxy).not.toHaveBeenCalled();
});

it("passes only the first registered Show me result and restores it from private history", async () => {
  mockProxy.mockResolvedValue(streamFrames([
    ["TOOL_CALL_START", { toolCallId: "discover", toolCallName: "show_me" }],
    ["TOOL_CALL_RESULT", { tool_call_id: "discover", content: '{"targets":[{"id":"rag-collections"}]}' }],
    ["TOOL_CALL_START", { toolCallId: "unknown", toolCallName: "show_me" }],
    ["TOOL_CALL_RESULT", { tool_call_id: "unknown", content: '{"target_id":"https://example.org/"}' }],
    ["TOOL_CALL_START", { toolCallId: "target", toolCallName: "show_me" }],
    ["TOOL_CALL_ARGS", { toolCallId: "target", delta: '{"selector":"#example"}' }],
    ["TOOL_CALL_END", { toolCallId: "target" }],
    ["TOOL_CALL_RESULT", { tool_call_id: "target", content: '{"target_id":"platform-default-model","selector":"#example"}' }],
    ["TOOL_CALL_START", { toolCallId: "later", toolCallName: "show_me" }],
    ["TOOL_CALL_RESULT", { tool_call_id: "later", content: '{"target_id":"add-agent"}' }],
    ["RUN_FINISHED", {}],
  ]));
  const payload = await (await ask()).text();
  expect(payload).toContain("platform-default-model");
  expect(payload).not.toMatch(/add-agent|example\.org|selector|rag-collections/);
  const reply = { content: "", showTarget: "platform-default-model" };
  expect(mockUpdate).toHaveBeenCalledWith("platform_helper_history", expect.anything(),
    { $set: { reply, updated_at: expect.any(Date) } });
  const date = new Date("2026-01-02T00:00:00.000Z");
  mockFind.mockResolvedValue([{
    subject: session.sub, conversation_id: thread, turn_id: turn, message: "Where is the default?",
    created_at: date, updated_at: date, reply,
  }]);
  const detail = await GET_THREAD(historyRequest(`/${thread}`), { params: Promise.resolve({ id: thread }) });
  const restored = await detail.json();
  expect(restored.messages[1].stream_events).toMatchObject([
    { type: "tool_start", toolData: { tool_name: "show_me" } },
    { type: "tool_end", toolData: { result: '{"target_id":"platform-default-model"}' } },
  ]);
});

it("streams complete safe lines before a message ends and screens multiline credentials", async () => {
  let downstream!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const reader = new TextDecoder();
  mockProxy.mockResolvedValue(new Response(new ReadableStream({
    start(controller) { downstream = controller; },
  }), { headers: { "Content-Type": "text/event-stream" } }));
  const emit = (type: string, data: Record<string, unknown>) => {
    downstream.enqueue(encoder.encode(formatAgUiSseFrame(type, data)));
  };

  const response = await ask();
  const body = response.body!.getReader();
  emit("TEXT_MESSAGE_START", { messageId: "message" });
  const explanation = "Rotate the password through the authorization page. A cookie may contain a secret.\n";
  emit("TEXT_MESSAGE_CONTENT", { messageId: "message", delta: explanation });
  expect(reader.decode((await body.read()).value)).toContain("event: TEXT_MESSAGE_START");
  expect(reader.decode((await body.read()).value)).toContain("A cookie may contain a secret.");

  emit("TEXT_MESSAGE_CONTENT", { messageId: "message", delta: "password\n:\n" });
  emit("TEXT_MESSAGE_CONTENT", { messageId: "message", delta: "private-value\n" });
  emit("TEXT_MESSAGE_END", { messageId: "message" });
  emit("RUN_FINISHED", {});
  downstream.close();
  let remainder = "";
  for (let chunk = await body.read(); !chunk.done; chunk = await body.read()) {
    remainder += reader.decode(chunk.value);
  }
  expect(remainder).toContain("[redacted]");
  expect(remainder).not.toContain("private-value");
});

it("requires a same-origin browser session with a human bearer before writing a ticket", async () => {
  expect((await ask({}, { Origin: "https://other.example.test" })).status).toBe(403);
  expect((await ask({}, { Authorization: "Bearer not-a-browser" })).status).toBe(401);
  mockAuth.mockResolvedValueOnce({ user, session: { ...session, accessToken: undefined } });
  expect((await ask()).status).toBe(401);
  mockAuth.mockResolvedValueOnce({ user, session: { ...session, sub: "anonymous-local-dev" } });
  expect((await ask()).status).toBe(401);
  mockEnable.mockReturnValue(false);
  expect((await ask()).status).toBe(404);
  expect(mockInsert).not.toHaveBeenCalled();
});

it("rejects malformed turns and enforces its caller rate limit before writing a ticket", async () => {
  expect((await ask({ conversation_id: "../existing-conversation" })).status).toBe(400);
  expect((await ask({ message: " " })).status).toBe(400);
  mockConsume.mockReturnValue({ allowed: false, retryAfterSec: 10 });
  expect((await ask()).status).toBe(429);
  expect(mockInsert).not.toHaveBeenCalled();
});

it("reviews an owned proposal in a durable Helper turn without resolving a model", async () => {
  const message = `Review ${changeId}`;
  mockReadPlatformChange.mockResolvedValue({ change_id: changeId, status: "pending", diff: { name: { after: "Example draft" } } });
  mockFindFirstTurn.mockImplementation(() => Promise.resolve(mockInsert.mock.calls[0][1]));

  const response = await ask({ message });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  expect(response.headers.get("cache-control")).toContain("no-store");
  const payload = await response.text();
  expect(payload).toContain("event: TOOL_CALL_START");
  expect(payload).toContain("propose_platform_change");
  expect(payload).toContain(changeId);
  expect(payload).toContain("event: RUN_FINISHED");
  expect(payload).not.toContain("Example draft");
  expect(mockReadPlatformChange).toHaveBeenCalledWith(changeId, { subject: session.sub }, {
    user, session, request: expect.any(NextRequest),
  });
  expect(mockInsert).toHaveBeenCalledTimes(1);
  expect(mockInsert).toHaveBeenCalledWith("platform_helper_history", expect.objectContaining({ message, turn_id: turn }));
  expect(mockUpdate).toHaveBeenCalledWith("platform_helper_history", expect.anything(), {
    $set: { reply: { content: "Here is the requested proposal.", changeIds: [changeId] }, updated_at: expect.any(Date) },
  });
  await mockAfter.mock.calls[0][0]();
  expect(mockUpdate).toHaveBeenCalledWith("platform_helper_history", expect.anything(), {
    $set: { title: "Review proposed change" },
  });
  expect(mockReadPlatformLlm).not.toHaveBeenCalled();
  expect(mockGenerateTitle).not.toHaveBeenCalled();
  expect(mockProxy).not.toHaveBeenCalled();
});

it("rejects a proposal outside the actor's access before saving or dispatching the review command", async () => {
  const message = `Review ${changeId}`;
  mockReadPlatformChange.mockRejectedValue(new ApiError("Pending platform change not found", 404));
  expect((await ask({ message }, { Origin: "https://other.example.test" })).status).toBe(403);
  expect(mockReadPlatformChange).not.toHaveBeenCalled();
  expect((await ask({ message })).status).toBe(404);
  expect(mockReadPlatformChange).toHaveBeenCalledTimes(1);
  expect(mockInsert).not.toHaveBeenCalled();
  expect(mockReadPlatformLlm).not.toHaveBeenCalled();
  expect(mockProxy).not.toHaveBeenCalled();
});

it("rejects image attachments on an exact review command", async () => {
  expect((await ask({ message: `Review ${changeId}`, files: [screenshot] })).status).toBe(400);
  expect(mockReadPlatformChange).not.toHaveBeenCalled();
  expect(mockProxy).not.toHaveBeenCalled();
});

function historyRequest(path = "", headers: Record<string, string> = {}) {
  return new NextRequest(`https://example.test/api/platform/helper/history${path}`, { headers });
}

it("returns private summaries and converts a legacy review link to an inline proposal in the restored thread", async () => {
  const date = new Date("2026-01-02T00:00:00.000Z");
  mockHistoryRows.mockResolvedValue([{ _id: thread, conversation_id: thread, message: "Show agent options.",
    created_at: date, updated_at: date }]);
  mockFind.mockResolvedValue([{
    subject: session.sub, conversation_id: thread, turn_id: turn, message: "Show agent options.",
    created_at: date, updated_at: date, reply: { content: "Here are the options.", reviewPaths: [reviewPath] },
  }]);
  const list = await GET_HISTORY(historyRequest("?page=2"), undefined);
  expect(list.headers.get("Cache-Control")).toBe("private, no-store");
  expect(await list.json()).toEqual({ items: [{ _id: thread, title: "Show agent options.",
    created_at: date.toISOString(), updated_at: date.toISOString() }], has_more: false });
  expect(mockHistoryPage).toHaveBeenCalledWith(expect.objectContaining({ subject: session.sub }), 30, 31);
  expect(mockAggregate).toHaveBeenCalledWith("platform_helper_history", expect.arrayContaining([
    { $match: { subject: session.sub, conversation_id: { $in: [thread] } } },
  ]));
  const detail = await GET_THREAD(historyRequest(`/${thread}`), { params: Promise.resolve({ id: thread }) });
  expect(mockFind).toHaveBeenCalledWith("platform_helper_history", { subject: session.sub, conversation_id: thread });
  const payload = await detail.json();
  expect(payload.messages).toMatchObject([
    { role: "user", content: "Show agent options.", metadata: { turn_id: turn } },
    { role: "assistant", content: "Here are the options.", metadata: { turn_id: turn }, stream_events: [
      { type: "content", content: "Here are the options." },
      { type: "tool_start" }, { type: "tool_end", toolData: { result: JSON.stringify({ change_id: changeId, status: "pending" }) } },
    ] },
  ]);
  expect(payload).not.toHaveProperty("subject");
});

it("loads only the saved title for the signed-in subject's header", async () => {
  const created = new Date();
  mockFindFirstTurn.mockResolvedValueOnce({ message: "Draft a checklist", created_at: created })
    .mockResolvedValueOnce({ title: "Release Checklist", message: "Draft a checklist", created_at: created });
  const context = { params: Promise.resolve({ id: thread }) };
  const request = () => historyRequest(`/${thread}?view=title`);

  expect(await (await GET_THREAD(request(), context)).json()).toEqual({ title: "Draft a checklist", title_pending: true });
  expect(await (await GET_THREAD(request(), context)).json()).toEqual({ title: "Release Checklist" });
  expect(mockFind).not.toHaveBeenCalled();
  expect(mockFindFirstTurn).toHaveBeenCalledWith(
    { subject: session.sub, conversation_id: thread },
    expect.objectContaining({ projection: { title: 1, message: 1, created_at: 1 } }),
  );
});

it("looks up history only for the signed-in subject and gives missing and other threads the same response", async () => {
  mockAuth.mockResolvedValueOnce({ user, session: { ...session, sub: "another-user" } });
  const context = { params: Promise.resolve({ id: thread }) };
  expect((await GET_THREAD(historyRequest(`/${thread}`), context)).status).toBe(404);
  expect(mockFind).not.toHaveBeenCalled();
  expect((await GET_HISTORY(historyRequest("", { "Sec-Fetch-Site": "same-site" }), undefined)).status).toBe(403);
  expect((await GET_HISTORY(historyRequest("", { Authorization: "Bearer example" }), undefined)).status).toBe(401);
  mockEnable.mockReturnValue(false);
  expect((await GET_HISTORY(historyRequest(), undefined)).status).toBe(404);
});

it("keeps a run rejected before admission out of the transcript", async () => {
  mockProxy.mockResolvedValue(streamFrames([
    ["TEXT_MESSAGE_CONTENT", { messageId: "message", delta: "Incomplete draft\n" }],
    ["RUN_ERROR", { message: "An error occurred." }],
  ]));
  expect(await (await ask()).text()).toContain("event: RUN_ERROR");
  expect(insertedHistoryTurn()).toBeUndefined();
  expect(mockUpdate).not.toHaveBeenCalled();
});

it("generates a title from the screened first message with the signed-in identity without blocking the reply", async () => {
  const { generateConversationTitle } = jest.requireActual("@/lib/server/conversation-title.server");
  mockGenerateTitle.mockImplementationOnce(generateConversationTitle);
  mockFindFirstTurn.mockImplementation(() => Promise.resolve(insertedHistoryTurn()));
  process.env.DYNAMIC_AGENTS_URL = "https://runtime.example.test";
  let finishTitle!: (response: Response) => void;
  const fetchSuggest = jest.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
    const headers = new Headers(init?.headers);
    const context = headers.get("X-User-Context");
    if (!context || context === "browser-supplied" || headers.get("Authorization") !== `Bearer ${bearer}`) {
      return Response.json({ detail: "Missing or invalid gateway identity" }, { status: 401 });
    }
    expect(JSON.parse(Buffer.from(context, "base64").toString("utf8"))).toEqual({
      email: user.email, name: null, is_admin: false, is_authorized: true, can_view_admin: false,
      can_access_dynamic_agents: false,
    });
    const sent = JSON.parse(String(init?.body));
    expect(sent.model).toEqual(model);
    expect(JSON.parse(sent.user_message)).toEqual({
      first_message: 'Show agent options for {"password": "[redacted]"}.',
    });
    return new Promise(resolve => { finishTitle = resolve; });
  });
  try {
    const response = await ask({
      message: 'Show agent options for {"password": "example-private"}.',
      page_id: "/dynamic-agents",
      focused_resource: { kind: "agent", resource_id: "example-agent" },
      title: "Client supplied title",
    }, { "X-User-Context": "browser-supplied" });
    expect(await response.text()).toContain("event: RUN_FINISHED");
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(fetchSuggest).toHaveBeenCalledTimes(1);
    expect(fetchSuggest.mock.calls[0][0]).toBe("https://runtime.example.test/api/v1/assistant/suggest");
    finishTitle(Response.json({ content: "Review agent options" }));
    await mockAfter.mock.calls[0][0]();
    expect(mockUpdate).toHaveBeenCalledWith("platform_helper_history", expect.objectContaining({
      _id: insertedHistoryTurn()._id, subject: session.sub, conversation_id: thread, turn_id: turn,
      title: { $exists: false },
    }), { $set: { title: "Review agent options" } });
    expect(mockInsert.mock.calls[1][1]).not.toHaveProperty("userContextHeader");
  } finally {
    fetchSuggest.mockRestore();
  }
});

it("does not request another title for a follow-up or a titled first turn", async () => {
  const first = { _id: "original-turn", turn_id: turn, message: "Original prompt" };
  mockFindFirstTurn.mockResolvedValueOnce(first).mockResolvedValueOnce({ ...first, title: "Original title" });
  await (await ask({ turn_id: "follow-up" })).text();
  await mockAfter.mock.calls[0][0]();
  await (await ask()).text();
  await mockAfter.mock.calls[1][0]();
  expect(mockGenerateTitle).not.toHaveBeenCalled();
  expect(mockUpdate).not.toHaveBeenCalled();
});

it.each(["disabled", "rate limited", "no suggestion", "unsafe suggestion"])(
  "keeps the fallback title when title generation is %s",
  async (condition) => {
    mockFindFirstTurn.mockResolvedValue({ _id: "first-turn", turn_id: turn, message: "Show agent options." });
    if (condition === "disabled") mockPlatformSettings.mockResolvedValueOnce(null).mockResolvedValue({ platform_helper_enabled: false });
    if (condition === "rate limited") mockConsume.mockReturnValueOnce({ allowed: true }).mockReturnValue({ allowed: false });
    if (condition === "no suggestion") mockGenerateTitle.mockResolvedValue(undefined);
    if (condition === "unsafe suggestion") mockGenerateTitle.mockResolvedValue(`Review ${bearer}`);
    const response = await ask();
    expect(await response.text()).toContain("event: RUN_FINISHED");
    await mockAfter.mock.calls[0][0]();
    expect(mockGenerateTitle).toHaveBeenCalledTimes(condition === "disabled" || condition === "rate limited" ? 0 : 1);
    expect(mockUpdate).toHaveBeenCalledWith("platform_helper_history", expect.objectContaining({
      title: { $exists: false },
    }), { $set: { title: "" } });
  },
);

it("indicates pending titles only for recent unsettled helper turns", async () => {
  const date = new Date();
  const summary = { message: "Show agent options.", created_at: date, updated_at: date };
  mockHistoryRows.mockResolvedValue([
    { _id: thread, conversation_id: thread, ...summary, title: null },
    { _id: "finished", conversation_id: "finished", ...summary, title: "" },
    { _id: "old", conversation_id: "old", ...summary, created_at: new Date(date.getTime() - 60_000), title: null },
  ]);
  const list = await GET_HISTORY(historyRequest(), undefined);
  const { items } = await list.json();
  expect(items[0]).toMatchObject({ _id: thread, title: "Show agent options.", title_pending: true });
  expect(items[1]).not.toHaveProperty("title_pending");
  expect(items[2]).not.toHaveProperty("title_pending");
});

it("shows the persisted title in both history and the restored conversation", async () => {
  const title = "Review agent options";
  const date = new Date();
  const summary = { message: "Show agent options.", title, created_at: date, updated_at: date };
  mockHistoryRows.mockResolvedValue([{ _id: thread, conversation_id: thread, ...summary }]);
  mockFind.mockResolvedValue([{ ...summary, turn_id: turn, conversation_id: thread }]);
  const list = await GET_HISTORY(historyRequest(), undefined);
  const detail = await GET_THREAD(historyRequest(`/${thread}`), { params: Promise.resolve({ id: thread }) });
  expect((await list.json()).items[0]).toMatchObject({ _id: thread, title });
  expect(await detail.json()).toMatchObject({ _id: thread, title });
  expect(mockAggregate).toHaveBeenCalledWith("platform_helper_history", expect.arrayContaining([
    { $group: expect.objectContaining({ title: { $first: "$title" } }) },
  ]));
});

it("screens quoted input secrets and the session bearer before either persistent write", async () => {
  await (await ask({ message: `{"password": "private-value"}\n${bearer}` })).text();
  expect(mockInsert).toHaveBeenCalledTimes(2);
  for (const [, record] of mockInsert.mock.calls) {
    expect(record.message).toBe('{"password": "[redacted]"}\n[redacted]');
  }
});

it("reports a storage error before dispatch or on terminal write failure", async () => {
  const log = jest.spyOn(console, "error").mockImplementation(() => {});
  try {
    mockInsert.mockImplementationOnce(async () => {}).mockRejectedValueOnce(new Error("example storage error"));
    expect(await (await ask()).text()).toContain("The helper could not save this turn");
    mockProxy.mockResolvedValue(streamFrames([
      ["TEXT_MESSAGE_CONTENT", { messageId: "message", delta: "Example response\n" }],
      ["RUN_FINISHED", {}],
    ]));
    mockUpdate.mockRejectedValueOnce(new Error("example storage error"));
    const payload = await (await ask()).text();
    expect(payload).toContain("Example response");
    expect(payload).toContain("event: RUN_ERROR");
    expect(payload).not.toContain("event: RUN_FINISHED");
    expect(payload).not.toContain("example storage error");
  } finally {
    log.mockRestore();
  }
});

const screenshot = {
  mime_type: "image/png", name: "example.png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX2YAAAAASUVORK5CYII=",
};

it("binds a user-selected image only to the private ticket and restores metadata in history", async () => {
  const response = await ask({ message: "", files: [{ ...screenshot, name: "example/" + bearer + ".png" }] });
  expect(response.status).toBe(200);
  await response.text();
  const history = mockInsert.mock.calls.find(([collection]) => collection === "platform_helper_history")?.[1];
  const ticket = mockInsert.mock.calls.find(([collection]) => collection === "platform_helper_turn_tickets")?.[1];
  const descriptor = { name: "[redacted].png", mime_type: "image/png", size: Buffer.byteLength(screenshot.data, "base64") };
  expect(history).toMatchObject({ subject: session.sub, conversation_id: thread, message: "", attachments: [descriptor] });
  expect(JSON.stringify(history)).not.toContain(screenshot.data);
  expect(ticket).toMatchObject({
    subject: session.sub, conversation_id: thread, files: [{ ...screenshot, name: descriptor.name }],
  });
  expect(JSON.parse(mockProxy.mock.calls[0][1])).toEqual({ ticket: expect.stringMatching(/^[a-f0-9]{64}$/) });
  mockFind.mockResolvedValue([history]);
  const detail = await GET_THREAD(historyRequest("/" + thread), { params: Promise.resolve({ id: thread }) });
  expect(await detail.json()).toMatchObject({ messages: [{
    role: "user", content: "", artifacts: [{
      type: "attachment", name: descriptor.name, data: { mime_type: descriptor.mime_type, size: descriptor.size },
    }],
  }] });
});

it.each([
  { ...screenshot, mime_type: "image/jpeg" },
  { ...screenshot, data: "not-an-image" },
  { ...screenshot, mime_type: "image/svg+xml" },
  { ...screenshot, uri: "https://example.test/image.png" },
])("rejects an invalid image before saving or proxying the turn", async file => {
  expect((await ask({ files: [file] })).status).toBe(400);
  expect(mockInsert).not.toHaveBeenCalled();
  expect(mockProxy).not.toHaveBeenCalled();
});

it("checks decoded per-file and cumulative image limits", async () => {
  const maxImage = Buffer.alloc(2 * 1024 * 1024);
  Buffer.from(screenshot.data, "base64").copy(maxImage);
  const exact = { ...screenshot, data: maxImage.toString("base64") };
  const oversized = { ...screenshot, data: Buffer.concat([maxImage, Buffer.from([0])]).toString("base64") };
  expect((await ask({ files: [oversized] })).status).toBe(413);
  expect((await ask({ files: [exact, exact, screenshot] })).status).toBe(413);
  expect(mockInsert).not.toHaveBeenCalled();
});

it("rejects an image when the upload exceeds the per-turn image count", async () => {
  expect((await ask({ files: Array(4).fill(screenshot) })).status).toBe(400);
  expect(mockInsert).not.toHaveBeenCalled();
});

it.each(["platform_helper_turn_tickets", "platform_helper_history"])(
  "screens a serialized token before writing %s",
  async collection => {
    const response = await ask({ message: JSON.stringify({ token: "synthetic-marker" }) });
    expect(response.status).toBe(200);
    await response.text();
    expect(mockInsert).toHaveBeenCalledWith(collection, expect.objectContaining({
      message: '{"token":"[redacted]"}',
    }));
  },
);

it("holds a serialized credential across streamed lines until its whole value can be masked", async () => {
  mockProxy.mockResolvedValue(streamFrames([
    ["RUN_STARTED", {}],
    ["TEXT_MESSAGE_START", { messageId: "message" }],
    ["TEXT_MESSAGE_CONTENT", { messageId: "message", delta: 'Example {"authToken"\n' }],
    ["TEXT_MESSAGE_CONTENT", { messageId: "message", delta: ':\n"synthetic-marker",\n"headers": {\n' }],
    ["TEXT_MESSAGE_CONTENT", { messageId: "message", delta: '"custom": "private-header"\n' }],
    ["TEXT_MESSAGE_CONTENT", { messageId: "message", delta: '}, "count": 1}\n' }],
    ["TEXT_MESSAGE_END", { messageId: "message" }],
    ["RUN_FINISHED", {}],
  ]));
  const response = await (await ask()).text();
  expect(response).toContain("[redacted]");
  expect(response).toContain("count");
  expect(response).not.toMatch(/synthetic-marker|private-header/);
});
