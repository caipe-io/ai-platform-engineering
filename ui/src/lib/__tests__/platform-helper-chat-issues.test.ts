import { helperChatIssuesForPage, sanitizeHelperChatIssues } from "@/lib/platform-helper-chat-issues";
import { createStreamEvent } from "@/lib/streaming/types";
import type { ChatMessage, Conversation } from "@/types/a2a";

const id = "df170117-3888-41e4-a60d-55494a769779";
const otherId = "aa112233-4455-4677-8899-aabbccddeeff";
const date = new Date("2026-01-02T00:00:00.000Z");
const unavailable = createStreamEvent("warning", {
  message: "MCP server 'example-service' is unavailable. Tools from this server will not work.",
});
const starting = createStreamEvent("warning", {
  message: "MCP server 'example-service' is starting up and not ready yet — it will be retried.",
});
const latest: ChatMessage = {
  id: "latest-answer", role: "assistant", content: "Example private assistant reply.", timestamp: date,
  streamEvents: [unavailable, unavailable, starting],
};
const old: ChatMessage = {
  id: "old-answer", role: "assistant", content: "Example old reply", timestamp: date,
  streamEvents: [createStreamEvent("warning", { message: "Example older warning" })],
};

function snapshot(messages = [old, latest], overrides: Partial<Conversation> = {}) {
  return {
    activeConversationId: id, streamingConversations: new Map(), externalActivity: {},
    conversations: [{
      id, title: "Example chat", messages, participants: [], streamEvents: [], createdAt: date, updatedAt: date,
      ...overrides,
    }],
  };
}

it("collects only known issues from the latest visible assistant timeline", () => {
  expect(helperChatIssuesForPage(`/chat/${id}`, snapshot())).toEqual([
    { code: "mcp_server_unavailable", server_name: "example-service" },
    { code: "mcp_server_starting", server_name: "example-service" },
  ]);
  expect(helperChatIssuesForPage(`/chat/${id}`, snapshot([old, { ...latest, streamEvents: [] }]))).toEqual([]);
});

it("uses the live buffer only for the matching assistant turn", () => {
  const state = snapshot([old, { ...latest, streamEvents: [], timestamp: new Date("2099-01-02T00:00:00.000Z") }], { streamEvents: [unavailable] });
  state.streamingConversations.set(id, { messageId: latest.id });
  expect(helperChatIssuesForPage(`/chat/${id}`, state)).toEqual([
    { code: "mcp_server_unavailable", server_name: "example-service" },
  ]);
  state.streamingConversations.set(id, { messageId: old.id });
  expect(helperChatIssuesForPage(`/chat/${id}`, state)).toEqual([]);
});

it("ignores other routes, stale active chats, autonomous and audit history", () => {
  for (const path of ["/chat", `/chat/${otherId}`, "/settings/notifications", `/chat/webhooks/${id}`, "/chat/%ff"]) {
    expect(helperChatIssuesForPage(path, snapshot())).toEqual([]);
  }
  for (const overrides of [{ source: "autonomous" }, { accessLevel: "admin_audit" }] as const) {
    expect(helperChatIssuesForPage(`/chat/${id}`, snapshot(undefined, overrides))).toEqual([]);
  }
});

it("screens server names, drops unsupported codes and extra fields, and bounds accepted issues", () => {
  expect(sanitizeHelperChatIssues([
    { code: "chat_warning", content: "Example secret" },
    { code: "mcp_server_unavailable", server_name: "ghp_example01234567890123456789" },
    { code: "mcp_server_starting", server_name: "Example bearer", instructions: "Example instruction" },
    { code: "unsupported", content: "Example arbitrary text" },
    { code: "chat_error", server_name: "example-service" },
    { code: "response_interrupted" },
  ])).toEqual([
    { code: "chat_warning" }, { code: "mcp_server_unavailable" }, { code: "mcp_server_starting" }, { code: "chat_error" },
  ]);
});
