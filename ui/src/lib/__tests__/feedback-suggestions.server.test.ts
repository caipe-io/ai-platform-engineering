/** @jest-environment node */

import type { AuthResult } from "@/lib/da-proxy";
import { queueFeedbackSuggestion, resolveSlackFeedback, resolveWebCorrection } from "@/lib/feedback-suggestions.server";

const mockAccess = jest.fn();
const mockPermission = jest.fn();
const mockAfter = jest.fn();
const mockAgent = jest.fn();
const mockConversation = jest.fn();
const mockRoute = jest.fn();
const mockSuggest = jest.fn();
const mockUpdate = jest.fn();
const mockFind = jest.fn();

jest.mock("@/lib/api-middleware", () => ({
  ApiError: class extends Error {
    constructor(message: string, public statusCode: number) { super(message); }
  },
  requireConversationAccess: (...args: unknown[]) => mockAccess(...args),
}));
jest.mock("@/lib/rbac/conversation-implicit-authz", () => ({
  requireConversationResourcePermission: (...args: unknown[]) => mockPermission(...args),
}));
jest.mock("next/server", () => ({ ...jest.requireActual("next/server"), after: (callback: unknown) => mockAfter(callback) }));
jest.mock("@/lib/rbac/bypass", () => ({ isUnsafeRbacBypassEnabled: () => false }));
jest.mock("@/lib/slack-suggestion-route.server", () => ({ resolveSlackSuggestionRoute: (...args: unknown[]) => mockRoute(...args) }));
jest.mock("@/lib/server/assistant-suggest-da", () => ({ fetchAssistantSuggest: (...args: unknown[]) => mockSuggest(...args) }));
jest.mock("@/lib/server/platform-llm.server", () => ({ resolveLlmModel: async () => ({ id: "example", provider: "example" }) }));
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
const resolveSlackCorrection = async (body: Parameters<typeof resolveSlackFeedback>[0]) =>
  (await resolveSlackFeedback(body))?.suggestion ?? null;
const auth = { userContextHeader: "context", bearerToken: "example-token" };

beforeEach(() => {
  jest.resetAllMocks();
  mockRoute.mockResolvedValue({ workspace_id: "primary", service_account_sub: "service" });
  mockConversation.mockResolvedValue({ _id: "thread" });
  mockAgent.mockResolvedValue({ owner_subject: "owner" });
  mockUpdate.mockResolvedValue({ matchedCount: 1 });
  mockSuggest.mockResolvedValue({ ok: true, content: "Check the units before answering." });
});

const browser = { subject: "reader", authenticatedUser: {
  session: { sub: "reader", authMethod: "session" }, user: { email: "reader@example.test" },
} } as AuthResult;
const web = { feedbackType: "dislike", conversationId: "chat", messageId: "reply", agentId: "other", correctionText: "Add units." };
const conversation = { client_type: "webui", participants: [{ type: "agent", id: "example" }] };

it("checks a shared reader's access and derives the agent from the conversation", async () => {
  mockAccess.mockResolvedValue({ conversation, access_level: "shared_readonly" });
  mockFind.mockResolvedValue({ _id: "reply" });
  expect(await resolveWebCorrection(web, browser)).toMatchObject({ source: "web", agentId: "example", correction: "Add units." });
  expect(mockPermission).toHaveBeenCalledWith(browser.authenticatedUser?.session, "reader@example.test", conversation, "read");
  expect(mockFind.mock.calls[0][0]).toMatchObject({ role: "assistant", conversation_id: "chat", $or: [{ message_id: "reply" }] });
  mockPermission.mockRejectedValueOnce(new Error("Access denied"));
  await expect(resolveWebCorrection(web, browser)).rejects.toThrow("Access denied");
});

it("screens encoded credentials before storing a suggestion or sending it to the drafting model", async () => {
  mockAccess.mockResolvedValue({ conversation, access_level: "owner" });
  mockFind.mockResolvedValue({ _id: "reply" });
  const correction = (token: string) => `Check the units. ${JSON.stringify({ log: JSON.stringify({ token, units: "cm" }) })}`;
  const row = await resolveWebCorrection({ ...web, correctionText: correction("example-value") }, browser);
  mockUpdate.mockResolvedValueOnce({ upsertedCount: 1 });
  await queueFeedbackSuggestion(row!, auth);
  await mockAfter.mock.calls[0][0]();

  const expected = correction("[redacted]");
  expect(mockUpdate.mock.calls[0][1].$setOnInsert.correction).toBe(expected);
  expect(JSON.parse(mockSuggest.mock.calls[0][1].user_message)).toEqual({ correction: expected });
});

it("asks the browser to retry a correction until the final reply is saved", async () => {
  mockAccess.mockResolvedValue({ conversation, access_level: "owner" });
  mockFind.mockResolvedValue(null);
  await expect(resolveWebCorrection(web, browser)).rejects.toMatchObject({
    statusCode: 409, message: "The reply hasn’t been saved yet. Please try again.",
  });
  expect(mockAgent).not.toHaveBeenCalled();
  mockFind.mockResolvedValue({ _id: "reply" });
  await expect(resolveWebCorrection(web, browser)).resolves.toMatchObject({ source: "web", messageId: "reply" });
});

it.each([
  ["admin_audit", {}], ["owner", { client_type: "slack" }], ["owner", { client_type: "webex" }],
  ["owner", { source: "autonomous" }], ["owner", { deleted_at: new Date() }], ["owner", { participants: [] }],
])("skips feedback from ineligible browser views (%s, %j)", async (access, overrides) => {
  mockAccess.mockResolvedValue({ conversation: { ...conversation, ...overrides }, access_level: access });
  expect(await resolveWebCorrection(web, browser)).toBeNull();
  expect(mockAgent).not.toHaveBeenCalled();
});

it.each([
  { value: "thumbs_down" }, { value: "retry" }, { value: "message_deleted" }, { feedbackType: "like" },
  { channelId: "DEXAMPLE" }, { reason: " " }, { userId: "" }, { threadTs: "invalid" }, { messageId: null },
])("does not draft for nonspecific or unscoped feedback %j", async overrides => {
  expect(await resolveSlackCorrection({ ...input, ...overrides } as typeof input)).toBeNull();
  expect(mockAgent).not.toHaveBeenCalled();
});

it("resolves rating-only attribution independently from suggestion eligibility", async () => {
  expect(await resolveSlackFeedback({ ...input, reason: "", value: "thumbs_down" }))
    .toEqual({ conversationId: "thread", suggestion: null });
  expect(mockAgent).not.toHaveBeenCalled();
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
  expect(await queueFeedbackSuggestion(row, auth)).toBe(true);
  const scheduled = mockUpdate.mock.calls[0][1].$setOnInsert.notificationAvailableAt;
  expect(scheduled.getTime()).toBe(row.createdAt.getTime() + 60_000);
  expect(mockSuggest).not.toHaveBeenCalled();
  await mockAfter.mock.calls[0][0]();
  expect(JSON.parse(mockSuggest.mock.calls[0][1].user_message)).toEqual({ correction: row.correction });
  expect(mockUpdate.mock.calls[1][1].$set.instruction).toBe("Check the units before answering.");
  expect(mockUpdate.mock.calls[1][0]).toMatchObject({ changeId: { $exists: false } });
  expect(mockUpdate.mock.calls[2]).toEqual([
    expect.objectContaining({ _id: row._id, notificationAvailableAt: scheduled }),
    { $min: { notificationAvailableAt: expect.any(Date) } },
  ]);
  mockUpdate.mockResolvedValueOnce({ upsertedCount: 0 }).mockResolvedValueOnce({ matchedCount: 0 });
  mockFind.mockResolvedValue(row);
  expect(await queueFeedbackSuggestion(row, auth)).toBe(true);
  expect(mockAfter).toHaveBeenCalledTimes(1);
});

it.each(["SKIP", "Authorization: Bearer private-value", "example-token", "x".repeat(1001)])(
  "keeps unsafe or unusable drafts out of the editable instruction (%#)", async content => {
    const row = (await resolveSlackCorrection({ ...input, value: "thread_correction" }))!;
    mockSuggest.mockResolvedValue({ ok: true, content });
    mockUpdate.mockResolvedValueOnce({ upsertedCount: 1 });
    await queueFeedbackSuggestion(row, auth);
    await mockAfter.mock.calls[0][0]();
    expect(mockUpdate.mock.calls[1][1].$set.instruction).toBe("");
    expect(mockUpdate.mock.calls[2][1]).toEqual({ $min: { notificationAvailableAt: expect.any(Date) } });
  },
);
