/** @jest-environment node */

import { readOpenFgaTuples } from "@/lib/rbac/openfga";
import { getBySub } from "@/lib/service-accounts";
import { callSlackBotAdmin } from "@/lib/slack-bot-admin";
import {
  appendSlackSuggestionRouteInstruction,
  readSlackSuggestionRouteReceipt,
  resolveSlackSuggestionRoute,
} from "@/lib/slack-suggestion-route.server";
import { SLACK_CHANNEL_INSTRUCTIONS_MAX_LENGTH } from "@/types/slack-rebac";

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
jest.mock("@/lib/service-accounts", () => ({ getBySub: jest.fn() }));
jest.mock("@/lib/slack-bot-admin", () => ({ callSlackBotAdmin: jest.fn() }));

const key = { workspace_id: "example", channel_id: "CEXAMPLE", agent_id: "example-agent" };
const account = "example-account";
const suggestion = "example-suggestion";
const revision = "example-revision";
const actor = "example-user";
const route = {
  ...key,
  execution_identity: { mode: "service_account", service_account_sub: account },
  channel_instructions: "Use short headings.",
  suggestion_revision: revision,
};
const snapshot = {
  ...key,
  service_account_sub: account,
  channel_instructions: route.channel_instructions,
  revision,
};

const prevTeam = process.env.SLACK_WORKSPACE_ID;
const prevAlias = process.env.SLACK_WORKSPACE_ALIAS;

beforeEach(() => {
  jest.resetAllMocks();
  process.env.SLACK_WORKSPACE_ID = "TEXAMPLE";
  process.env.SLACK_WORKSPACE_ALIAS = key.workspace_id;
  jest.mocked(getBySub).mockResolvedValue({ status: "active" } as NonNullable<Awaited<ReturnType<typeof getBySub>>>);
  jest.mocked(readOpenFgaTuples).mockResolvedValue({ tuples: [{ key: {
    user: `slack_channel:${key.workspace_id}--${key.channel_id}`,
    object: `agent:${key.agent_id}`,
    relation: "user",
  } }] });
});

afterAll(() => {
  if (prevTeam === undefined) delete process.env.SLACK_WORKSPACE_ID;
  else process.env.SLACK_WORKSPACE_ID = prevTeam;
  if (prevAlias === undefined) delete process.env.SLACK_WORKSPACE_ALIAS;
  else process.env.SLACK_WORKSPACE_ALIAS = prevAlias;
});

it("resolves an exact enabled, opted-in service-account route under its configured workspace alias", async () => {
  mockFindOne.mockResolvedValue(route);

  await expect(resolveSlackSuggestionRoute("TEXAMPLE", key.channel_id, key.agent_id)).resolves.toEqual(snapshot);

  expect(mockFindOne).toHaveBeenCalledWith({
    ...key,
    status: "active",
    enabled: { $ne: false },
    feedback_suggestions: true,
    "execution_identity.mode": "service_account",
  });
  expect(readOpenFgaTuples).toHaveBeenCalledWith({
    tuple: { user: `slack_channel:example--${key.channel_id}`, relation: "user", object: `agent:${key.agent_id}` },
    pageSize: 1,
  });
});

it("never falls back to another workspace or the unknown namespace", async () => {
  mockFindOne.mockResolvedValue(null);

  await expect(resolveSlackSuggestionRoute("TOTHER", key.channel_id, key.agent_id)).resolves.toBeNull();
  await expect(resolveSlackSuggestionRoute("unknown", key.channel_id, key.agent_id)).resolves.toBeNull();

  expect(mockFindOne).toHaveBeenCalledTimes(1);
  expect(mockFindOne).toHaveBeenCalledWith(expect.objectContaining({ workspace_id: "TOTHER" }));
  expect(readOpenFgaTuples).not.toHaveBeenCalled();
});

it("rejects routes without an active service account or a channel grant", async () => {
  mockFindOne.mockResolvedValue(route);
  jest.mocked(getBySub).mockResolvedValueOnce(null);
  await expect(resolveSlackSuggestionRoute(key.workspace_id, key.channel_id, key.agent_id)).resolves.toBeNull();

  jest.mocked(readOpenFgaTuples).mockResolvedValueOnce({ tuples: [] });
  await expect(resolveSlackSuggestionRoute(key.workspace_id, key.channel_id, key.agent_id)).resolves.toBeNull();
});

it("keeps an old pending receipt after 100 approvals and prunes finalized or expired receipts", async () => {
  const pending = "example-pending-suggestion";
  const oldReceipt = { id: pending, instruction: "Use short headings." };
  const approvedIds = [pending, ...Array.from({ length: 99 }, (_, index) => `example-suggestion-${index}`)];
  mockFindOne.mockResolvedValueOnce(null).mockResolvedValueOnce({
    ...route,
    applied_suggestion_ids: [oldReceipt, ...approvedIds.slice(1)],
  });
  mockFindSuggestions.mockReturnValue({ toArray: async () => [{ _id: pending }] });
  mockUpdateOne.mockResolvedValue({ modifiedCount: 1 });

  await expect(appendSlackSuggestionRouteInstruction(snapshot, "  Cite supporting material.  ", actor, suggestion)).resolves.toBe(true);

  expect(mockFindSuggestions).toHaveBeenCalledWith(
    { _id: { $in: approvedIds }, status: "pending", expiresAt: { $gt: expect.any(Date) } },
    { projection: { _id: 1 }, readPreference: "primary" },
  );
  expect(mockUpdateOne).toHaveBeenCalledWith(
    expect.objectContaining({
      ...key,
      status: "active",
      enabled: { $ne: false },
      feedback_suggestions: true,
      "execution_identity.mode": "service_account",
      "execution_identity.service_account_sub": account,
      suggestion_revision: revision,
      applied_suggestion_ids: { $ne: suggestion },
      "applied_suggestion_ids.id": { $ne: suggestion },
    }),
    expect.objectContaining({
      $set: expect.objectContaining({
        channel_instructions: "Use short headings.\n\nCite supporting material.",
        updated_by: actor,
        suggestion_revision: expect.any(String),
        applied_suggestion_ids: [oldReceipt, { id: suggestion, instruction: "Cite supporting material." }],
      }),
    }),
  );
  expect(mockUpdateOne.mock.calls[0][1].$set.suggestion_revision).not.toBe(revision);
  expect(callSlackBotAdmin).toHaveBeenCalledWith("/admin/slack/routes/reload", expect.objectContaining({
    method: "POST",
    body: { workspace_id: key.workspace_id, channel_id: key.channel_id },
  }));

  const persisted = mockUpdateOne.mock.calls[0][1].$set;
  mockFindOne.mockResolvedValue({ applied_suggestion_ids: persisted.applied_suggestion_ids });
  await expect(appendSlackSuggestionRouteInstruction(
    { ...snapshot, revision: persisted.suggestion_revision }, "Use short headings.", actor, pending,
  )).resolves.toBe(true);
  expect(mockUpdateOne).toHaveBeenCalledTimes(1);
});

it("does not overwrite a concurrent route edit or apply the same suggestion again", async () => {
  mockFindOne.mockResolvedValueOnce(null).mockResolvedValueOnce(route).mockResolvedValueOnce(null);
  mockUpdateOne.mockResolvedValue({ modifiedCount: 0 });

  await expect(appendSlackSuggestionRouteInstruction(snapshot, "Add a summary.", actor, suggestion)).resolves.toBe(false);
  expect(callSlackBotAdmin).not.toHaveBeenCalled();

  mockUpdateOne.mockClear();
  const receipt = { id: suggestion, instruction: "Add a summary." };
  mockFindOne.mockResolvedValue({ applied_suggestion_ids: [receipt] });
  await expect(readSlackSuggestionRouteReceipt(key.workspace_id, key.channel_id, key.agent_id, suggestion)).resolves.toEqual(receipt);
  await expect(appendSlackSuggestionRouteInstruction(snapshot, "Add a summary.", actor, suggestion)).resolves.toBe(true);
  await expect(appendSlackSuggestionRouteInstruction(snapshot, "Add a title.", actor, suggestion)).resolves.toBe(false);
  expect(mockFindOne).toHaveBeenLastCalledWith({
    ...key, $or: [{ applied_suggestion_ids: suggestion }, { "applied_suggestion_ids.id": suggestion }],
  }, { projection: { applied_suggestion_ids: 1 } });
  expect(mockUpdateOne).not.toHaveBeenCalled();
});

it("recognizes legacy receipt IDs but cannot confirm their instruction", async () => {
  mockFindOne.mockResolvedValue({ applied_suggestion_ids: [suggestion] });

  await expect(readSlackSuggestionRouteReceipt(key.workspace_id, key.channel_id, key.agent_id, suggestion))
    .resolves.toEqual({ id: suggestion, instruction: null });
  await expect(appendSlackSuggestionRouteInstruction(snapshot, "Add a summary.", actor, suggestion)).resolves.toBe(false);
  expect(mockUpdateOne).not.toHaveBeenCalled();
});

it("enforces the aggregate instruction limit without mutating the route", async () => {
  mockFindOne.mockResolvedValueOnce(null).mockResolvedValueOnce({
    ...route,
    channel_instructions: "x".repeat(SLACK_CHANNEL_INSTRUCTIONS_MAX_LENGTH),
  });

  await expect(appendSlackSuggestionRouteInstruction(snapshot, "Add a summary.", actor, suggestion)).rejects.toMatchObject({ statusCode: 409 });
  expect(mockUpdateOne).not.toHaveBeenCalled();
});
