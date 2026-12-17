/** @jest-environment node */
import { createHash, createHmac } from "node:crypto";
import { hasAppAssistantCompletion } from "../assistant-completion";
import { ASSISTANT_MESSAGE_ID_HEADER, ASSISTANT_TURN_ID_HEADER } from "../request-headers";
import { proxyAgenticAppAssistantStream } from "../assistant-stream";
import { getAgenticAppRoutingSnapshot } from "../config";
import { proxyAgenticAppRequest } from "../proxy";
import { ApiError } from "@/lib/api-error";
import type { AuthResult } from "@/lib/da-proxy";
import type { Conversation } from "@/types/mongodb";
import type { ConfiguredAgenticApp } from "@/types/agentic-app";

jest.mock("../config", () => ({ getAgenticAppRoutingSnapshot: jest.fn() }));
jest.mock("../proxy", () => ({ proxyAgenticAppRequest: jest.fn() }));
const mockRecordCompletion = jest.fn();
const mockFindCompletion = jest.fn();
const mockFindConversation = jest.fn();
const mockWithConversationLock = jest.fn();
const mockRunExclusive = jest.fn();
jest.mock("@/lib/mongodb", () => ({
  getCollection: async (name: string) => {
    if (name === "conversations") return { findOne: mockFindConversation };
    if (name === "app_assistant_completions") return { updateOne: mockRecordCompletion, findOne: mockFindCompletion };
    throw new Error(`Unexpected collection ${name}`);
  },
}));
jest.mock("@/lib/rbac/conversation-sharing-mutation", () => ({
  withConversationSharingLock: (...args: unknown[]) => mockWithConversationLock(...args),
}));
const secret = "example-key-".repeat(4);
const body = JSON.stringify({ conversation_id: "example-chat", agent_id: "example-agent", message: "Hello", protocol: "agui" });
const auth = { subject: "example-user", bearerToken: "example-token", authenticatedUser: { user: { role: "user" },
  session: { authMethod: "bearer", authorizedParty: "example-bot" } } } as AuthResult;
const conversation = { _id: "example-chat", client_type: "webex", participants: [{ type: "agent", id: "example-agent" }],
  metadata: { webex_room_id: "example-room", webex_space_id: "example-space", webex_message_id: "example-thread", webex_is_direct: true } } as Conversation;
let app: ConfiguredAgenticApp;
function request() {
  const proof = { version: 1, client: "webex", kind: "direct", conversationId: conversation._id, agentId: "example-agent",
    roomId: "example-room", spaceId: "example-space", threadId: "example-thread", method: "POST", path: "/api/v1/chat/stream/start",
    iat: Math.floor(Date.now() / 1000), tokenHash: createHash("sha256").update("example-token").digest("hex"),
    bodyHash: createHash("sha256").update(body).digest("hex") };
  const encoded = Buffer.from(JSON.stringify(proof)).toString("base64url");
  return new Request("https://example.test/api/v1/chat/stream/start", { method: "POST", body,
    headers: { "x-caipe-webex-context": encoded, "x-caipe-webex-signature": createHmac("sha256", secret).update("caipe.webex.assistant.v1\n" + encoded).digest("hex") } });
}
beforeEach(() => {
  jest.clearAllMocks(); process.env.WEBEX_LINK_HMAC_SECRET = secret; process.env.KEYCLOAK_WEBEX_BOT_CLIENT_ID = "example-bot";
  app = { installation: { appId: "example-app", installed: true, enabled: true }, manifest: { ui: { assistant: {
    agentId: "example-agent", label: "Ask", name: "Example", streamPath: "/api/example/chat", supportedClients: ["webui", "webex"] } } } } as ConfiguredAgenticApp;
  jest.mocked(getAgenticAppRoutingSnapshot).mockReturnValue([app]);
  mockRecordCompletion.mockResolvedValue({ acknowledged: true });
  mockFindCompletion.mockResolvedValue(null);
  mockFindConversation.mockResolvedValue({ _id: conversation._id });
  const guard = { runExclusive: mockRunExclusive };
  mockRunExclusive.mockImplementation((write: () => Promise<unknown>) => write());
  mockWithConversationLock.mockImplementation((_id, operation: (held: typeof guard) => Promise<unknown>) => operation(guard));
  jest.mocked(proxyAgenticAppRequest).mockResolvedValue(new Response("data: example\n\n", { headers: { "content-type": "text/event-stream" } }));
});
afterEach(() => { delete process.env.WEBEX_LINK_HMAC_SECRET; delete process.env.KEYCLOAK_WEBEX_BOT_CLIENT_ID; });
it("forwards the authorized human and verified Webex context to the existing app proxy", async () => {
  const result = await proxyAgenticAppAssistantStream(request(), auth, conversation, JSON.parse(body), "start");
  expect(result!.status).toBe(200);
  expect(proxyAgenticAppRequest).toHaveBeenCalledWith(expect.any(Request), expect.anything(), auth.authenticatedUser,
    expect.objectContaining({ client: "webex", kind: "direct", conversationId: "example-chat" }), undefined);
});
it.each(["unsupported", "disabled", "service-account", "bad-agent", "missing-proof", "unsupported-operation"])("never falls back or forwards %s", async variant => {
  let caller = auth, input = JSON.parse(body);
  const req = request();
  if (variant === "unsupported") delete app.manifest.ui.assistant!.supportedClients;
  if (variant === "disabled") app.installation.enabled = false;
  if (variant === "service-account") caller = { ...auth, isServiceAccount: true };
  if (variant === "bad-agent") input = { ...input, agent_id: "other-agent" };
  if (variant === "missing-proof") req.headers.delete("x-caipe-webex-context");
  const result = await proxyAgenticAppAssistantStream(req, caller, conversation, input, variant === "unsupported-operation" ? "resume" : "start");
  expect(result).not.toBeNull(); expect(result!.ok).toBe(false); expect(proxyAgenticAppRequest).not.toHaveBeenCalled();
});
it("preserves the browser caller and rejects a non-SSE native response", async () => {
  const browser = { ...auth, bearerToken: undefined, authenticatedUser: { ...auth.authenticatedUser!, session: { authMethod: "session" } } } as AuthResult;
  const chat = { ...conversation, client_type: "webui" } as Conversation;
  jest.mocked(proxyAgenticAppRequest).mockResolvedValue(new Response("{}", { headers: { "content-type": "application/json" } }));
  expect((await proxyAgenticAppAssistantStream(request(), browser, chat, JSON.parse(body), "start"))!.status).toBe(502);
});

it("preserves an explicit false checkbox value in the browser stream request forwarded to the app", async () => {
  app.manifest.ui.assistant!.hostOptions = { version: "1.0", controls: [{
    id: "research", kind: "checkbox", label: "Personal research", requestKey: "personal_research", defaultChoice: "disabled",
    choices: [{ id: "disabled", label: "Disabled", value: false }, { id: "enabled", label: "Enabled", value: true }],
  }] };
  const browser = { ...auth, bearerToken: undefined,
    authenticatedUser: { ...auth.authenticatedUser!, session: { authMethod: "session" } },
  } as AuthResult;
  const chat = { ...conversation, client_type: "webui" } as Conversation;
  const input = { ...JSON.parse(body), forwarded_props: { personal_research: false } };
  const req = new Request("https://example.test/api/v1/chat/stream/start", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
  });

  expect((await proxyAgenticAppAssistantStream(req, browser, chat, input, "start"))!.status).toBe(200);
  expect(proxyAgenticAppRequest).toHaveBeenCalledTimes(1);
  const forwardedRequest = jest.mocked(proxyAgenticAppRequest).mock.calls[0][0];
  expect(await forwardedRequest.json()).toEqual(input);
});

describe("server confirmation of app assistant replies", () => {
  const chat = { ...conversation, client_type: "webui" } as Conversation;
  const browser = {
    ...auth, authenticatedUser: { ...auth.authenticatedUser!, session: { authMethod: "session" } },
  } as AuthResult;
  const turnId = "example-turn";
  const savedMessageId = "example-message";
  const run = { runId: "example-run", threadId: "example-chat" };
  const message = { messageId: "upstream-message" };

  function frame(event: string, data: Record<string, unknown>) {
    return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  }

  function replyFrames(lifecycle: Record<string, unknown> = run, answer = "Example reply ☀") {
    return [
      frame("RUN_STARTED", lifecycle),
      frame("TEXT_MESSAGE_START", { ...message, role: "assistant" }),
      frame("TEXT_MESSAGE_CONTENT", { ...message, delta: answer.slice(0, 8) }),
      frame("TEXT_MESSAGE_CONTENT", { ...message, delta: answer.slice(8) }),
      frame("TEXT_MESSAGE_END", message),
    ].join("");
  }

  const reply = replyFrames();
  const finished = frame("RUN_FINISHED", run);

  async function fromApp(upstream: string, operation: "start" | "resume" = "start", messageId = savedMessageId) {
    app.manifest.ui.assistant!.hostOptions = { version: "1.0", messageActions: [
      { id: "save", label: "Save", icon: "bookmark", path: "/api/example/save" },
    ] };
    app.manifest.ui.assistant!.resumePath = "/api/example/chat/resume";
    const payload = operation === "start"
      ? { ...JSON.parse(body), turn_id: turnId }
      : { ...JSON.parse(body), resume_data: {} };
    const request = new Request(`https://example.test/api/v1/chat/stream/${operation}`, {
      method: "POST", body: JSON.stringify(payload),
      headers: { [ASSISTANT_MESSAGE_ID_HEADER]: messageId, [ASSISTANT_TURN_ID_HEADER]: turnId },
    });
    const bytes = new TextEncoder().encode(upstream);
    const chunks = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < bytes.length; offset += 7) {
          controller.enqueue(bytes.subarray(offset, offset + 7));
        }
        controller.close();
      },
    });
    jest.mocked(proxyAgenticAppRequest).mockResolvedValue(new Response(chunks, { headers: { "content-type": "text/event-stream" } }));
    return proxyAgenticAppAssistantStream(request, browser, chat, payload, operation);
  }

  it.each(["start", "resume"] as const)("confirms a completed %s reply before forwarding the final frame", async (operation) => {
    let releaseWrite!: () => void;
    const writeReady = new Promise<void>(resolve => { releaseWrite = resolve; });
    mockRecordCompletion.mockReturnValue(writeReady);
    const started = operation === "resume" ? replyFrames({ ...run, turnId }) : reply;
    const upstream = started + finished;
    const response = await fromApp(upstream, operation);
    if (operation === "resume") {
      expect(proxyAgenticAppRequest).toHaveBeenCalledWith(
        expect.any(Request), expect.anything(), browser.authenticatedUser, undefined,
        { kind: "resume", requestedTurnId: turnId },
      );
    }
    const reader = response!.body!.getReader();
    const decoder = new TextDecoder();
    let forwarded = "";
    while (forwarded.length < upstream.length - 7) {
      const part = await reader.read();
      if (part.done) throw new Error("Reply stream ended early");
      forwarded += decoder.decode(part.value, { stream: true });
    }
    let terminalDelivered = false;
    const terminal = reader.read().then((part) => { terminalDelivered = true; return part; });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(terminalDelivered).toBe(false);

    expect(mockRecordCompletion).toHaveBeenCalledWith(
      { _id: JSON.stringify([chat._id, savedMessageId]) },
      { $setOnInsert: {
        conversation_id: chat._id, app_id: "example-app", agent_id: "example-agent",
        turn_id: turnId, message_id: savedMessageId,
        content_hash: createHash("sha256").update("Example reply ☀", "utf16le").digest("hex"),
      } },
      { upsert: true },
    );
    releaseWrite();
    forwarded += decoder.decode((await terminal).value, { stream: true });
    expect(forwarded + decoder.decode()).toBe(upstream);
    expect((await reader.read()).done).toBe(true);
  });

  it("confirms an initial reply when both runtime turn IDs match", async () => {
    const lifecycle = { ...run, turnId };
    const upstream = replyFrames(lifecycle) + frame("RUN_FINISHED", lifecycle);
    expect(await (await fromApp(upstream))!.text()).toBe(upstream);
    expect(mockRecordCompletion).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a missing runtime turn", reply + finished],
    ["a different runtime turn", replyFrames({ ...run, turnId: "different-turn" }) + finished],
    ["a different terminal turn", replyFrames({ ...run, turnId }) +
      frame("RUN_FINISHED", { ...run, turnId: "different-turn" })],
  ])("streams a resumed reply with %s without recording confirmation", async (_reason, upstream) => {
    expect(await (await fromApp(upstream, "resume"))!.text()).toBe(upstream);
    expect(mockRecordCompletion).not.toHaveBeenCalled();
  });

  it.each(["success", { type: "success" }])("confirms an AG-UI success outcome of %j", async (outcome) => {
    const upstream = reply + frame("RUN_FINISHED", { ...run, outcome });
    expect(await (await fromApp(upstream))!.text()).toBe(upstream);
    expect(mockRecordCompletion).toHaveBeenCalledTimes(1);
  });

  it("keeps reply confirmations independent and immutable when a turn is reused", async () => {
    const rows = new Map<string, Record<string, unknown>>();
    mockRecordCompletion.mockImplementation(async ({ _id }, { $setOnInsert }) => {
      if (!rows.has(_id)) rows.set(_id, { ...$setOnInsert, _id });
      return { acknowledged: true };
    });
    mockFindCompletion.mockImplementation(async (filter: Record<string, unknown>) => {
      const row = rows.get(String(filter._id));
      return row && Object.entries(filter).every(([key, value]) => row[key] === value) ? row : null;
    });

    const first = reply + finished;
    const second = replyFrames(run, "Another reply") + finished;
    for (const [upstream, id] of [[first, savedMessageId], [second, "second-message"], [first, savedMessageId], [second, savedMessageId]]) {
      expect(await (await fromApp(upstream, "start", id))!.text()).toBe(upstream);
    }
    const scope = { conversationId: chat._id, appId: "example-app", agentId: "example-agent", turnId, messageId: savedMessageId };
    await expect(hasAppAssistantCompletion(scope, "Example reply ☀")).resolves.toBe(true);
    await expect(hasAppAssistantCompletion(scope, "Another reply")).resolves.toBe(false);
    await expect(hasAppAssistantCompletion({ ...scope, messageId: "second-message" }, "Another reply")).resolves.toBe(true);
    expect(rows.size).toBe(2);
  });

  it("retries a confirmation after temporary conversation-lock contention", async () => {
    mockWithConversationLock.mockRejectedValueOnce(new ApiError("Conversation lock is held", 409));
    const upstream = reply + finished;

    expect(await (await fromApp(upstream))!.text()).toBe(upstream);

    expect(mockWithConversationLock).toHaveBeenCalledTimes(2);
    expect(mockRecordCompletion).toHaveBeenCalledTimes(1);
  });

  it("checks conversation existence under the deletion lock before a late confirmation", async () => {
    let finishDeletion!: () => void;
    let attemptedLock!: () => void;
    const deletion = new Promise<void>(resolve => { finishDeletion = resolve; });
    const entered = new Promise<void>(resolve => { attemptedLock = resolve; });
    mockWithConversationLock.mockImplementationOnce(async (_id, operation) => {
      attemptedLock();
      await deletion;
      return operation({ runExclusive: mockRunExclusive });
    });

    const upstream = reply + finished;
    const forwarded = (await fromApp(upstream))!.text();
    await Promise.race([entered, forwarded]);
    expect(mockWithConversationLock).toHaveBeenCalledWith(chat._id, expect.any(Function));
    expect(mockFindConversation).not.toHaveBeenCalled();

    mockFindConversation.mockResolvedValue(null);
    finishDeletion();
    expect(await forwarded).toBe(upstream);
    expect(mockFindConversation).toHaveBeenCalledWith(
      { _id: chat._id, client_type: "webui", deleted_at: null },
      { projection: { _id: 1 } },
    );
    expect(mockRecordCompletion).not.toHaveBeenCalled();
  });

  it.each([
    ["a truncated stream", reply],
    ["a cancellation", reply + frame("RUN_FINISHED", { ...run, outcome: "cancelled" })],
    ["an interrupted run", reply + frame("RUN_FINISHED", { ...run, outcome: "interrupt" })],
    ["a failed run", reply + frame("RUN_ERROR", { message: "Run failed" })],
    ["a different run's finish", reply + frame("RUN_FINISHED", { ...run, runId: "other-run" })],
    ["an initial RUN_STARTED with a conflicting turn", replyFrames({ ...run, turnId: "other-turn" }) + finished],
    ["an initial RUN_FINISHED with a conflicting turn", reply + frame("RUN_FINISHED", { ...run, turnId: "other-turn" })],
    ["a stream without an assistant answer", frame("RUN_STARTED", run) + finished],
    ["an unrelated thread", replyFrames({ ...run, threadId: "other-thread" }) + frame("RUN_FINISHED", { ...run, threadId: "other-thread" })],
    ["missing thread IDs", replyFrames({ runId: run.runId }) + frame("RUN_FINISHED", { runId: run.runId })],
    ["a finish from another thread", reply + frame("RUN_FINISHED", { ...run, threadId: "other-thread" })],
    ["a structured interruption", reply + frame("RUN_FINISHED", { ...run, outcome: { type: "interrupt", interrupts: [{ id: "example-interrupt" }] } })],
  ])("preserves %s without recording a completion", async (_name, upstream) => {
    const response = await fromApp(upstream);
    expect(await response!.text()).toBe(upstream);
    expect(mockRecordCompletion).not.toHaveBeenCalled();
  });
});
