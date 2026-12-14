/** @jest-environment node */

import { notifyAgentSuggestion } from "@/lib/notifications/agent-suggestions.server";
import { channelEnabled } from "@/lib/notifications/channels";

const mockGetCollection = jest.fn();
const mockQueryUsers = jest.fn();
const mockReadOpenFgaTuples = jest.fn();
const mockEnqueueNotification = jest.fn();
const mockReadSettings = jest.fn();

jest.mock("@/lib/mongodb", () => ({
  getCollection: (...args: unknown[]) => mockGetCollection(...args),
}));
jest.mock("@/lib/rbac/openfga", () => ({
  readOpenFgaTuples: (...args: unknown[]) => mockReadOpenFgaTuples(...args),
}));
jest.mock("@/lib/notifications/delivery.server", () => ({
  enqueueNotification: (...args: unknown[]) => mockEnqueueNotification(...args),
}));

const input = { ownerSubject: "test-owner", agentId: "agent + one", suggestionId: "suggestion-1" };

beforeEach(() => {
  jest.clearAllMocks();
  mockGetCollection.mockImplementation((name: string) =>
    name === "users" ? { find: mockQueryUsers } : { findOne: mockReadSettings },
  );
  mockQueryUsers.mockReturnValue({
    toArray: async () => [{ keycloak_sub: "test-owner", email: "owner@example.com" }],
  });
  mockReadSettings.mockResolvedValue(null);
});

it("queues generic copy for the owner only with an authenticated deep link and stable event key", async () => {
  await notifyAgentSuggestion(input);
  await notifyAgentSuggestion(input);

  expect(mockQueryUsers).toHaveBeenCalledWith({
    $or: [
      { keycloak_sub: { $in: ["test-owner"] } },
      { "metadata.keycloak_sub": { $in: ["test-owner"] } },
    ],
  });
  expect(mockReadOpenFgaTuples).not.toHaveBeenCalled();
  expect(mockEnqueueNotification).toHaveBeenCalledTimes(2);
  expect(mockEnqueueNotification.mock.calls[0]).toEqual(mockEnqueueNotification.mock.calls[1]);
  expect(mockEnqueueNotification).toHaveBeenCalledWith({
    id: "agent.suggestion_ready:agent_suggestion:suggestion-1:suggestion-1:test-owner",
    sourceId: "platform",
    sourceLabel: "agent",
    eventType: "agent.suggestion_ready",
    recipient: { subject: "test-owner", email: "owner@example.com" },
    title: "Agent prompt suggestion ready",
    message: "Review a prompt suggestion for an agent you own.",
    href: "/dynamic-agents/suggestions?agentId=agent+%2B+one&id=suggestion-1",
    severity: "info",
    retentionDays: expect.any(Number),
    correlationKey: undefined,
  });

  expect(channelEnabled("in_app", null, null, null)).toBe(true);
  expect(channelEnabled("slack", null, null, null)).toBe(false);
  expect(channelEnabled("webex", null, null, null)).toBe(false);
  expect(channelEnabled("web_push", null, null, null)).toBe(false);
});

it("respects the owner's opt-out from this event", async () => {
  mockReadSettings.mockResolvedValue({ notification_preferences: { events: { "agent.suggestion_ready": false } } });

  await notifyAgentSuggestion(input);

  expect(mockReadSettings).toHaveBeenCalledWith(
    { user_id: "owner@example.com" },
    { projection: { notification_preferences: 1 } },
  );
  expect(mockEnqueueNotification).not.toHaveBeenCalled();
});
