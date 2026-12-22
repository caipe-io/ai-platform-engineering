/** @jest-environment node */
import type { AuthResult } from "@/lib/da-proxy";
import type { ConfiguredAgenticApp } from "@/types/agentic-app";
import type { Conversation } from "@/types/mongodb";
import { findAgenticAppMessageAction, loadAssistantMessage, runAgenticAppMessageAction } from "../assistant-actions";
import { getAgenticAppRoutingSnapshot } from "../config";
import { proxyAgenticAppRequest } from "../proxy";

const mockFindOne = jest.fn();
const mockHasCompletion = jest.fn();
jest.mock("../config", () => ({ getAgenticAppRoutingSnapshot: jest.fn() }));
jest.mock("../assistant-completion", () => ({ hasAppAssistantCompletion: (...args: unknown[]) => mockHasCompletion(...args) }));
jest.mock("../proxy", () => ({ proxyAgenticAppRequest: jest.fn() }));
jest.mock("@/lib/mongodb", () => ({ getCollection: async () => ({ findOne: (...args: unknown[]) => mockFindOne(...args) }) }));
jest.mock("@/lib/audit", () => ({ getAuditBackend: () => ({ write: jest.fn() }) }));

const action = { id: "flag-answer", label: "Flag", icon: "flag", path: "/api/example/actions/flag" };
let app: ConfiguredAgenticApp;

beforeEach(() => {
  jest.clearAllMocks();
  mockHasCompletion.mockResolvedValue(true);
  app = { installation: { appId: "example-app", installed: true, enabled: true }, manifest: { ui: { assistant: {
    agentId: "example-agent", label: "Ask", name: "Example", streamPath: "/api/example/chat",
    hostOptions: { version: "1.0", messageActions: [action] } } } } } as unknown as ConfiguredAgenticApp;
  jest.mocked(getAgenticAppRoutingSnapshot).mockReturnValue([app]);
});

describe("findAgenticAppMessageAction", () => {
  it("resolves the declared action and its app-relative path", () => {
    expect(findAgenticAppMessageAction("example-agent", "flag-answer")).toEqual({
      appId: "example-app", action, path: ["api", "example", "actions", "flag"],
    });
  });

  it.each([
    ["an undeclared action", () => findAgenticAppMessageAction("example-agent", "other")],
    ["another agent", () => findAgenticAppMessageAction("other-agent", "flag-answer")],
  ])("returns null for %s", (_name, find) => {
    expect(find()).toBeNull();
  });

  it("returns null when the app does not support the web UI", () => {
    app.manifest.ui.assistant!.supportedClients = ["webex"];
    expect(findAgenticAppMessageAction("example-agent", "flag-answer")).toBeNull();
  });

  it("returns null when the app declares no actions", () => {
    delete app.manifest.ui.assistant!.hostOptions;
    expect(findAgenticAppMessageAction("example-agent", "flag-answer")).toBeNull();
  });

  it.each(["installed", "enabled"])("refuses an app that is not %s", (field) => {
    (app.installation as unknown as Record<string, boolean>)[field] = false;
    expect(() => findAgenticAppMessageAction("example-agent", "flag-answer")).toThrow();
  });

  it("refuses when two apps claim the assistant", () => {
    jest.mocked(getAgenticAppRoutingSnapshot).mockReturnValue([app, app]);
    expect(() => findAgenticAppMessageAction("example-agent", "flag-answer")).toThrow();
  });
});

describe("loadAssistantMessage", () => {
  const scope = { conversationId: "example-conversation", messageId: "example-message", appId: "example-app", agentId: "example-agent" };
  const saved = { role: "assistant", content: "Example answer", metadata: { turn_id: "t", is_final: true, turn_status: "done" } };
  function load() {
    return loadAssistantMessage(scope.conversationId, scope.messageId, scope.appId, scope.agentId);
  }

  it("returns the turn only when the saved assistant reply has a matching completion", async () => {
    mockFindOne.mockResolvedValue(saved);
    await expect(load()).resolves.toEqual({ turnId: "t" });
    expect(mockFindOne).toHaveBeenCalledWith({ conversation_id: scope.conversationId, message_id: scope.messageId });
    expect(mockHasCompletion).toHaveBeenCalledWith({ ...scope, turnId: "t" }, saved.content);
  });

  it("requires server confirmation even when storage marks the reply done", async () => {
    mockFindOne.mockResolvedValue(saved);
    mockHasCompletion.mockResolvedValue(false);
    await expect(load()).resolves.toBe("not-assistant");
  });

  it.each([
    ["a missing message", null, "missing"],
    ["a user message", { ...saved, role: "user" }, "not-assistant"],
    ["a system message", { ...saved, role: "system" }, "not-assistant"],
    ["an assistant message without a turn", { ...saved, metadata: {} }, "not-assistant"],
    ["an answer still streaming", { ...saved, metadata: { ...saved.metadata, is_final: false } }, "not-assistant"],
    ["an interrupted answer", { ...saved, metadata: { ...saved.metadata, turn_status: "interrupted" } }, "not-assistant"],
    ["a cancelled answer", { ...saved, metadata: { ...saved.metadata, turn_status: "cancelled" } }, "not-assistant"],
  ])("reports %s", async (_name, stored, expected) => {
    mockFindOne.mockResolvedValue(stored);
    await expect(load()).resolves.toBe(expected);
    expect(mockHasCompletion).not.toHaveBeenCalled();
  });
});

it("uses verified gateway dispatch only after confirming the saved reply", async () => {
  const conversation = {
    _id: "example-chat", client_type: "webui",
    participants: [{ type: "agent", id: "example-agent" }],
  } as Conversation;
  const auth = {
    subject: "example-user",
    authenticatedUser: { user: { role: "user" }, session: { authMethod: "session" } },
  } as AuthResult;
  const body = {
    conversation_id: "example-chat", agent_id: "example-agent",
    message_id: "example-reply", action_id: "flag-answer",
  };
  const run = () => runAgenticAppMessageAction(
    new Request("https://example.test/assistant-actions", { method: "POST" }),
    auth, conversation, body,
  );
  mockFindOne.mockResolvedValue({
    role: "assistant", content: "Example answer",
    metadata: { turn_id: "example-turn", is_final: true, turn_status: "done" },
  });
  mockHasCompletion.mockResolvedValueOnce(false);
  expect((await run()).status).toBe(409);
  expect(proxyAgenticAppRequest).not.toHaveBeenCalled();

  jest.mocked(proxyAgenticAppRequest).mockResolvedValueOnce(Response.json({}, {
    headers: { "x-caipe-decision-id": "example-decision" },
  }));
  expect((await run()).status).toBe(200);
  expect(proxyAgenticAppRequest).toHaveBeenCalledWith(
    expect.any(Request), expect.anything(), auth.authenticatedUser, undefined,
    { kind: "message-action", actionId: "flag-answer" },
  );
});
