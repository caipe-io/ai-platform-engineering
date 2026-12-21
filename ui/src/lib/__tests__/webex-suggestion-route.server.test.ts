/** @jest-environment node */

import { readOpenFgaTuples } from "@/lib/rbac/openfga";
import { callWebexBotAdmin } from "@/lib/webex-bot-admin";
import {
  appendWebexSuggestionRouteInstruction,
  readWebexSuggestionRouteReceipt,
  resolveWebexSuggestionRoute,
} from "@/lib/webex-suggestion-route.server";
import { WEBEX_SPACE_INSTRUCTIONS_MAX_LENGTH } from "@/types/webex-rebac";

const mockFindOne = jest.fn();
const mockUpdateOne = jest.fn();
const mockFindSuggestions = jest.fn();
jest.mock("@/lib/rbac/mongo-collections", () => ({
  getRbacCollection: () => ({ findOne: mockFindOne, updateOne: mockUpdateOne }),
}));
jest.mock("@/lib/mongodb", () => ({
  getCollection: async () => ({ find: mockFindSuggestions }),
}));
jest.mock("@/lib/rbac/openfga", () => ({ readOpenFgaTuples: jest.fn() }));
jest.mock("@/lib/webex-bot-admin", () => ({ callWebexBotAdmin: jest.fn() }));

const key = {
  workspace_id: "example",
  space_id: "example-space",
  agent_id: "example-agent",
  bot_id: "primary",
};
const args = [key.workspace_id, key.space_id, key.agent_id, key.bot_id] as const;
const tuple = {
  user: "webex_bot_installation:primary--example--example-space",
  relation: "user",
  object: "agent:example-agent",
};
const actor = "example-user";
const suggestion = "example-suggestion";
const revision = "example-revision";
const route = {
  ...key,
  feedback_suggestions: true,
  channel_instructions: "Use short headings.",
  suggestion_revision: revision,
};
const snapshot = { ...key, channel_instructions: route.channel_instructions, revision };

const originalEnv = process.env;

beforeEach(() => {
  jest.resetAllMocks();
  process.env = { ...originalEnv, WEBEX_WORKSPACE_ALIAS: key.workspace_id, WEBEX_WORKSPACE_ID: "example-org" };
  jest.mocked(readOpenFgaTuples).mockResolvedValue({ tuples: [{ key: tuple }] });
});

afterEach(() => {
  process.env = originalEnv;
});

it("resolves the active route for the specified bot with its direct agent grant", async () => {
  mockFindOne.mockResolvedValue(route);

  await expect(resolveWebexSuggestionRoute("example-org", key.space_id, key.agent_id, key.bot_id))
    .resolves.toEqual(snapshot);

  expect(mockFindOne).toHaveBeenCalledWith({
    workspace_id: key.workspace_id,
    space_id: key.space_id,
    bot_id: key.bot_id,
    status: "active",
    enabled: { $ne: false },
  }, { sort: { updated_at: -1, created_at: -1, priority: 1, agent_id: 1 } });
  expect(readOpenFgaTuples).toHaveBeenCalledWith({ tuple, pageSize: 1 });
});

it.each(["unknown", "unrelated"])("rejects %s as a workspace for an aliased deployment", async (workspace) => {
  await expect(resolveWebexSuggestionRoute(workspace, key.space_id, key.agent_id, key.bot_id)).resolves.toBeNull();
  expect(mockFindOne).not.toHaveBeenCalled();
});

it.each([
  { ...route, feedback_suggestions: undefined },
  { ...route, suggestion_revision: undefined },
  { ...route, agent_id: "secondary-agent" },
])("requires opt-in, a revision and the current agent binding", async (row) => {
  mockFindOne.mockResolvedValue(row);
  await expect(resolveWebexSuggestionRoute(...args)).resolves.toBeNull();
  expect(readOpenFgaTuples).not.toHaveBeenCalled();
});

it("rejects a different bot's grant", async () => {
  mockFindOne.mockResolvedValue(route);
  jest.mocked(readOpenFgaTuples).mockResolvedValue({ tuples: [{ key: { ...tuple, user: "webex_bot_installation:secondary--example--example-space" } }] });

  await expect(resolveWebexSuggestionRoute(...args)).resolves.toBeNull();
});

it("preserves every pending approval receipt using a route revision and reloads only the selected bot and space", async () => {
  const pendingIds = Array.from({ length: 101 }, (_, index) => `example-pending-${index}`);
  const approvedIds = [...pendingIds, "example-expired"];
  mockFindOne.mockResolvedValueOnce(null).mockResolvedValueOnce({
    ...route,
    applied_suggestion_ids: approvedIds,
  });
  mockFindSuggestions.mockReturnValue({ toArray: async () => pendingIds.map((_id) => ({ _id })) });
  mockUpdateOne.mockResolvedValue({ modifiedCount: 1 });

  await expect(appendWebexSuggestionRouteInstruction(snapshot, "  Cite examples.  ", actor, suggestion)).resolves.toBe(true);

  expect(mockFindSuggestions).toHaveBeenCalledWith(
    { _id: { $in: approvedIds }, status: "pending", expiresAt: { $gt: expect.any(Date) } },
    { projection: { _id: 1 }, readPreference: "primary" },
  );
  expect(mockUpdateOne).toHaveBeenCalledWith(
    {
      ...key,
      status: "active",
      enabled: { $ne: false },
      feedback_suggestions: true,
      suggestion_revision: revision,
      applied_suggestion_ids: { $ne: suggestion },
      "applied_suggestion_ids.id": { $ne: suggestion },
    },
    {
      $set: {
        channel_instructions: "Use short headings.\n\nCite examples.",
        updated_by: actor,
        updated_at: expect.any(String),
        suggestion_revision: expect.any(String),
        applied_suggestion_ids: [...pendingIds, { id: suggestion, instruction: "Cite examples." }],
      },
    },
  );
  expect(mockUpdateOne.mock.calls[0][1].$set.suggestion_revision).not.toBe(revision);
  expect(callWebexBotAdmin).toHaveBeenCalledWith("/admin/webex/routes/reload", expect.objectContaining({
    method: "POST",
    body: { workspace_id: key.workspace_id, space_id: key.space_id, bot_id: key.bot_id },
  }));
});

it("fails closed when the route changes before an approval is applied", async () => {
  mockFindOne.mockResolvedValueOnce(null).mockResolvedValueOnce(route).mockResolvedValueOnce(null);
  mockUpdateOne.mockResolvedValue({ modifiedCount: 0 });

  await expect(appendWebexSuggestionRouteInstruction(snapshot, "Cite examples.", actor, suggestion)).resolves.toBe(false);

  expect(callWebexBotAdmin).not.toHaveBeenCalled();
});

it("recovers retries using a receipt scoped to the same bot, space, and agent", async () => {
  const receipt = { id: suggestion, instruction: "Cite examples." };
  mockFindOne.mockResolvedValue({ applied_suggestion_ids: [receipt] });

  await expect(readWebexSuggestionRouteReceipt(...args, suggestion)).resolves.toEqual(receipt);
  await expect(appendWebexSuggestionRouteInstruction(snapshot, "Cite examples.", actor, suggestion)).resolves.toBe(true);
  await expect(appendWebexSuggestionRouteInstruction(snapshot, "Cite headings.", actor, suggestion)).resolves.toBe(false);

  expect(mockFindOne).toHaveBeenCalledWith({
    ...key, $or: [{ applied_suggestion_ids: suggestion }, { "applied_suggestion_ids.id": suggestion }],
  }, { projection: { applied_suggestion_ids: 1 } });
  expect(mockUpdateOne).not.toHaveBeenCalled();
});

it("enforces the total instruction size limit before writing", async () => {
  mockFindOne.mockResolvedValueOnce(null).mockResolvedValueOnce(route);

  await expect(appendWebexSuggestionRouteInstruction(
    snapshot, "x".repeat(WEBEX_SPACE_INSTRUCTIONS_MAX_LENGTH), actor, suggestion,
  )).rejects.toMatchObject({ statusCode: 409 });

  expect(mockUpdateOne).not.toHaveBeenCalled();
});
