/** @jest-environment node */

import { queueSlackSuggestion, resolveSlackCorrection } from "@/lib/slack-feedback-suggestions.server";

const mockAfter = jest.fn();
const mockAgent = jest.fn();
const mockConversation = jest.fn();
const mockRoute = jest.fn();
const mockSuggest = jest.fn();
const mockNotify = jest.fn();
const mockUpdate = jest.fn();
const mockFind = jest.fn();

jest.mock("next/server", () => ({ ...jest.requireActual("next/server"), after: (callback: unknown) => mockAfter(callback) }));
jest.mock("@/lib/rbac/bypass", () => ({ isUnsafeRbacBypassEnabled: () => false }));
jest.mock("@/lib/slack-suggestion-route.server", () => ({ resolveSlackSuggestionRoute: (...args: unknown[]) => mockRoute(...args) }));
jest.mock("@/lib/server/assistant-suggest-da", () => ({ fetchAssistantSuggest: (...args: unknown[]) => mockSuggest(...args) }));
jest.mock("@/lib/server/platform-llm.server", () => ({ resolveLlmModel: async () => ({ id: "example", provider: "example" }) }));
jest.mock("@/lib/notifications/agent-suggestions.server", () => ({ notifyAgentSuggestion: (input: unknown) => mockNotify(input) }));
jest.mock("@/lib/da-proxy", () => ({ buildBackendHeaders: () => ({ Authorization: "Bearer example" }) }));
jest.mock("@/lib/mongodb", () => ({
  getCollection: async (name: string) => {
    if (name === "conversations") return { findOne: mockConversation };
    if (name === "dynamic_agents") return { findOne: mockAgent };
    return { updateOne: mockUpdate, findOne: mockFind };
  },
}));

const input = {
  agentId: "example", channelId: "CEXAMPLE", workspaceId: "primary", threadTs: "100.100", messageId: "100.101",
  userId: "USECOND", feedbackType: "dislike", value: "wrong_answer", reason: "Check units. Authorization: Bearer private-value",
};
const auth = { userContextHeader: "context", bearerToken: "example-token" };

beforeEach(() => {
  jest.resetAllMocks();
  mockRoute.mockResolvedValue({ workspace_id: "primary", service_account_sub: "service" });
  mockConversation.mockResolvedValue({ _id: "thread" });
  mockAgent.mockResolvedValue({ owner_subject: "owner" });
  mockUpdate.mockResolvedValue({ matchedCount: 1 });
  mockSuggest.mockResolvedValue({ ok: true, content: "Check the units before answering." });
});

it.each([
  { value: "thumbs_down" }, { value: "retry" }, { value: "message_deleted" }, { feedbackType: "like" },
  { channelId: "DEXAMPLE" }, { reason: " " }, { userId: "" }, { threadTs: "invalid" }, { messageId: null },
])("does not draft for nonspecific or unscoped feedback %j", async overrides => {
  expect(await resolveSlackCorrection({ ...input, ...overrides } as typeof input)).toBeNull();
  expect(mockRoute).not.toHaveBeenCalled();
});

it("requires a current route, scoped service conversation, and an individual owner", async () => {
  mockRoute.mockResolvedValueOnce(null);
  expect(await resolveSlackCorrection(input)).toBeNull();
  mockConversation.mockResolvedValueOnce(null);
  expect(await resolveSlackCorrection(input)).toBeNull();
  expect(await resolveSlackCorrection({ ...input, conversationId: "different" })).toBeNull();
  mockAgent.mockResolvedValueOnce({});
  expect(await resolveSlackCorrection(input)).toBeNull();
  expect(mockConversation).toHaveBeenCalledWith(expect.objectContaining({
    client_type: "slack", "metadata.channel_id": input.channelId, "metadata.thread_ts": input.threadTs,
    created_by_service_account: "service", participants: { $elemMatch: { type: "agent", id: "example" } },
    $or: expect.arrayContaining([{ "metadata.workspace_id": "primary" }]),
  }), expect.anything());
});

it("deduplicates Slack retries, separates reporters and drafts from redacted text without the thread", async () => {
  const row = (await resolveSlackCorrection(input))!;
  expect(row.correction).not.toContain("private-value");
  expect((await resolveSlackCorrection({ ...input, userId: "UOTHER" }))?._id).not.toBe(row._id);
  expect((await resolveSlackCorrection(input))?._id).toBe(row._id);
  mockUpdate.mockResolvedValueOnce({ upsertedCount: 1 });
  expect(await queueSlackSuggestion(row, auth)).toBe(true);
  expect(mockSuggest).not.toHaveBeenCalled();
  await mockAfter.mock.calls[0][0]();
  expect(JSON.parse(mockSuggest.mock.calls[0][1].user_message)).toEqual({ correction: row.correction });
  expect(mockUpdate.mock.calls[1][1].$set.instruction).toBe("Check the units before answering.");
  expect(mockNotify).toHaveBeenCalledWith({ ownerSubject: "owner", agentId: "example", suggestionId: row._id });
  mockUpdate.mockResolvedValueOnce({ upsertedCount: 0 }).mockResolvedValueOnce({ matchedCount: 0 });
  mockFind.mockResolvedValue(row);
  expect(await queueSlackSuggestion(row, auth)).toBe(true);
  expect(mockAfter).toHaveBeenCalledTimes(1);
});

it.each(["SKIP", "Authorization: Bearer private-value", "example-token", "x".repeat(1001)])(
  "keeps unsafe or unusable drafts out of the editable instruction (%#)", async content => {
    const row = (await resolveSlackCorrection({ ...input, value: "thread_correction" }))!;
    mockSuggest.mockResolvedValue({ ok: true, content });
    mockUpdate.mockResolvedValueOnce({ upsertedCount: 1 });
    await queueSlackSuggestion(row, auth);
    await mockAfter.mock.calls[0][0]();
    expect(mockUpdate.mock.calls[1][1].$set.instruction).toBe("");
    expect(mockNotify).toHaveBeenCalledTimes(1);
  },
);
