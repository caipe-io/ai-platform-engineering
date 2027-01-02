/** @jest-environment node */

import { NextRequest } from "next/server";
import { ApiError } from "@/lib/api-error";
import { GET, POST } from "../route";

const mockAuth = jest.fn();
const mockOwner = jest.fn();
const mockRoute = jest.fn();
const mockAppend = jest.fn();
const mockReceipt = jest.fn();
const mockPropose = jest.fn();
const mockReadProposal = jest.fn();
const mockFind = jest.fn();
const mockFindOne = jest.fn();
const mockUpdate = jest.fn();

jest.mock("@/lib/api-middleware", () => ({
  ...jest.requireActual("@/lib/api-middleware"),
  getAuthFromBearerOrSession: () => mockAuth(),
}));
jest.mock("@/lib/agent-mutation-lock", () => ({ withAgentMutationLock: (_id: string, run: () => unknown) => run() }));
jest.mock("@/lib/platform-mcp/bot-chat.server", () => ({ requireBotAgentOwner: (...args: unknown[]) => mockOwner(...args) }));
jest.mock("@/lib/platform-changes.server", () => ({
  ...jest.requireActual("@/lib/platform-changes.server"),
  createPlatformChange: (...args: unknown[]) => mockPropose(...args),
  readPlatformChange: (id: string) => mockReadProposal(id),
}));
jest.mock("@/lib/slack-suggestion-route.server", () => ({
  resolveSlackSuggestionRoute: (...args: unknown[]) => mockRoute(...args),
  appendSlackSuggestionRouteInstruction: (...args: unknown[]) => mockAppend(...args),
  readSlackSuggestionRouteReceipt: (...args: unknown[]) => mockReceipt(...args),
}));
jest.mock("@/lib/webex-suggestion-route.server", () => ({
  resolveWebexSuggestionRoute: (...args: unknown[]) => mockRoute(...args),
  appendWebexSuggestionRouteInstruction: (...args: unknown[]) => mockAppend(...args),
  readWebexSuggestionRouteReceipt: (...args: unknown[]) => mockReceipt(...args),
}));
jest.mock("@/lib/feedback-suggestions.server", () => ({
  suggestionCollection: async () => ({
    find: mockFind, findOne: mockFindOne, updateOne: mockUpdate,
  }),
}));

const origin = "https://example.test";
const url = origin + "/api/dynamic-agents/suggestions";
const row = {
  _id: "a".repeat(64), ownerSubject: "owner", workspaceId: "primary", channelId: "CEXAMPLE", agentId: "example",
  createdAt: new Date(), status: "pending", serviceAccount: "service", correction: "Include the unit.", instruction: "Check units.",
};
const route = { service_account_sub: "service", revision: "one", channel_instructions: "Use plain language." };
const agent = { _id: row.agentId, name: "Example", owner_subject: "owner", system_prompt: "Answer questions." };
const env = process.env;
const list = () => GET(new NextRequest(url + "?agentId=example"), undefined);
const post = (body: object, headers = {}) => POST(new NextRequest(url, {
  method: "POST", headers: { origin, "content-type": "application/json", ...headers }, body: JSON.stringify(body),
}), undefined);

beforeEach(() => {
  jest.clearAllMocks();
  process.env = { ...env, NEXTAUTH_URL: origin, CAIPE_PLATFORM_MCP_ENABLED: "true" };
  mockAuth.mockResolvedValue({ session: { sub: "owner", authMethod: "session" }, user: { email: "owner@example.test" } });
  mockFind.mockReturnValue({ sort: () => ({ batchSize: () => [row] }) });
  mockFindOne.mockResolvedValue(row);
  mockUpdate.mockResolvedValue({ matchedCount: 1 });
  mockOwner.mockResolvedValue(agent);
  mockRoute.mockResolvedValue(route);
  mockAppend.mockResolvedValue(true);
  mockReceipt.mockResolvedValue(undefined);
  mockPropose.mockResolvedValue({ change_id: "change" });
});
afterEach(() => { process.env = env; });

async function decision(action = "apply_channel") {
  const response = await list();
  expect(response.headers.get("Cache-Control")).toContain("no-store");
  const { data } = await response.json();
  return { id: row._id, action, instruction: "Always include the unit.", revision: data[0].revision };
}

it("scopes reads and approvals to the signed-in owner and matching current binding", async () => {
  const input = await decision();
  expect(mockFind).toHaveBeenCalledWith(expect.objectContaining({ ownerSubject: "owner", agentId: "example", status: { $in: ["pending", "proposed"] } }));
  expect((await post(input, { origin: "https://other.test" })).status).toBe(403);
  expect((await post(input, { authorization: "Bearer example" })).status).toBe(404);
  mockOwner.mockRejectedValue(new ApiError("Ownership changed", 403));
  expect((await (await list()).json()).data).toEqual([]);
  expect((await post(input)).status).toBe(403);
  mockOwner.mockResolvedValue(agent);
  mockRoute.mockResolvedValue({ ...route, service_account_sub: "different" });
  expect((await post(input)).status).toBe(404);
  expect(mockAppend).not.toHaveBeenCalled();
});

it("rejects stale reviews, secrets, and concurrent saves", async () => {
  const input = await decision();
  mockRoute.mockResolvedValueOnce({ ...route, revision: "two" });
  expect((await post(input)).status).toBe(409);
  expect((await post({ ...input, instruction: "Authorization: Bearer private-value" })).status).toBe(400);
  expect((await post({ ...input, instruction: " " })).status).toBe(400);
  mockAppend.mockResolvedValue(false);
  expect((await post(input)).status).toBe(409);
  expect(mockUpdate).not.toHaveBeenCalled();
});

it("applies exactly the owner's channel edit even with MCP off, and reconciles an existing receipt", async () => {
  process.env.CAIPE_PLATFORM_MCP_ENABLED = "false";
  const input = await decision();
  expect((await post({ ...input, action: "propose_global" })).status).toBe(403);
  expect((await post(input)).status).toBe(200);
  expect(mockAppend).toHaveBeenCalledWith(route, input.instruction, "owner", row._id);
  expect(mockUpdate.mock.calls[0][1].$set).toMatchObject({ status: "applied", instruction: input.instruction });
  mockReceipt.mockResolvedValue({ id: row._id, instruction: input.instruction });
  expect((await post(input)).status).toBe(200);
  expect(mockAppend).toHaveBeenCalledTimes(1);
  expect(mockPropose).not.toHaveBeenCalled();
});

it.each(["slack", "webex"])("reconciles the actual %s edit after a failed status write and rejects different text", async (source) => {
  mockFindOne.mockResolvedValue({ ...row, source, botId: "primary" });
  const input = await decision();
  mockUpdate.mockRejectedValueOnce(new ApiError("Write unavailable", 503));
  expect((await post(input)).status).toBe(503);

  mockReceipt.mockResolvedValue({ id: row._id, instruction: input.instruction });
  expect((await post({ ...input, instruction: "Include a short example." })).status).toBe(409);
  expect(mockUpdate.mock.calls[1][1].$set).toEqual({ status: "applied", instruction: input.instruction });
  expect(mockAppend).toHaveBeenCalledTimes(1);
});

it("does not claim success or change the draft when a legacy receipt has no verifiable instruction", async () => {
  const input = await decision();
  mockReceipt.mockResolvedValue({ id: row._id, instruction: null });
  expect((await post(input)).status).toBe(409);
  expect(mockUpdate.mock.calls[0][1].$set).toEqual({ status: "applied" });
  expect(mockAppend).not.toHaveBeenCalled();
});

it("keeps an undecided global diff discoverable without exposing correction text in list results", async () => {
  const proposed = { ...row, status: "proposed", changeId: "change" };
  mockFind.mockReturnValue({ sort: () => ({ batchSize: () => [proposed] }) });
  mockReadProposal.mockResolvedValueOnce({ status: "pending" }).mockResolvedValueOnce({ status: "applied" });
  expect((await (await list()).json()).data).toEqual([expect.objectContaining({
    status: "proposed", correction: "", channelInstructions: "", instruction: "",
  })]);
  expect((await (await list()).json()).data).toEqual([]);
});

it("stages a revision-bound global change and leaves the channel alone", async () => {
  const input = await decision("propose_global");
  const response = await (await post(input)).json();
  const changeId = mockUpdate.mock.calls[0][1].$set.changeId;
  expect(changeId).toMatch(/^chg_/);
  expect(response.data.changeId).toBe(changeId);
  expect(mockPropose).toHaveBeenCalledWith(expect.objectContaining({
    actor: { subject: "owner" }, resourceId: row.agentId, expectedRevision: expect.any(String),
    changes: { system_prompt: agent.system_prompt + "\n\n" + input.instruction },
  }), changeId);
  expect(mockAppend).not.toHaveBeenCalled();
});

it("pages past resolved proposals and returns at most fifty visible suggestions", async () => {
  const rows = Array.from({ length: 110 }, (_, index) => index < 50
    ? { ...row, status: "proposed", changeId: "change" + index }
    : { ...row, _id: String(index) });
  mockFind.mockReturnValue({ sort: () => ({ batchSize: () => rows }) });
  mockReadProposal.mockResolvedValue({ status: "applied" });
  const { data } = await (await list()).json();
  expect(data).toHaveLength(50);
  expect(data[0].id).toBe("50");
  expect(data[49].id).toBe("99");
});

it("recovers a committed proposal if the suggestion status update fails", async () => {
  const input = await decision("propose_global");
  mockUpdate.mockResolvedValueOnce({ matchedCount: 1 }).mockRejectedValueOnce(new ApiError("Write unavailable", 503));
  expect((await post(input)).status).toBe(503);
  const reserved = mockUpdate.mock.calls[0][1].$set;
  mockFindOne.mockResolvedValue({ ...row, ...reserved });
  mockReadProposal.mockResolvedValue({
    kind: "agent", operation: "update", resource_id: row.agentId, status: "pending",
    diff: { system_prompt: { before: agent.system_prompt, after: agent.system_prompt + "\n\n" + input.instruction } },
  });
  expect((await (await post(input)).json()).data.changeId).toBe(reserved.changeId);
  expect(mockPropose).toHaveBeenCalledTimes(1);
  expect(mockUpdate.mock.calls[2][1].$set.status).toBe("proposed");
});

it("reuses a reservation if proposal creation fails before the insert", async () => {
  const input = await decision("propose_global");
  mockPropose.mockRejectedValueOnce(new ApiError("Write unavailable", 503));
  expect((await post(input)).status).toBe(503);
  const reserved = mockUpdate.mock.calls[0][1].$set;
  mockFindOne.mockResolvedValue({ ...row, ...reserved });
  mockReadProposal.mockRejectedValueOnce(new ApiError("Missing", 404));
  expect((await (await post(input)).json()).data.changeId).toBe(reserved.changeId);
  expect(mockPropose.mock.calls[1][1]).toBe(mockPropose.mock.calls[0][1]);
  expect(mockUpdate).toHaveBeenCalledTimes(2);
});

it("does not replace a reservation after an ambiguous proposal write", async () => {
  const input = await decision("propose_global");
  mockPropose.mockRejectedValueOnce(new ApiError("Write unavailable", 503));
  expect((await post(input)).status).toBe(503);
  expect(mockUpdate.mock.calls[0][0]).toMatchObject({ changeId: { $exists: false } });
  mockFindOne.mockResolvedValue({ ...row, ...mockUpdate.mock.calls[0][1].$set });
  mockReadProposal.mockRejectedValue(new ApiError("Missing", 404));

  expect((await post({ ...input, instruction: "Include a short example." })).status).toBe(409);
  expect((await post({ ...input, action: "dismiss" })).status).toBe(409);
  expect((await post({ ...input, action: "apply_channel" })).status).toBe(409);
  expect(mockUpdate).toHaveBeenCalledTimes(1);
  expect(mockPropose).toHaveBeenCalledTimes(1);
  expect(mockAppend).not.toHaveBeenCalled();
});

it("rejects a saved proposal whose prompt differs from its reservation", async () => {
  const input = await decision("propose_global");
  mockFindOne.mockResolvedValue({ ...row, changeId: "change", instruction: input.instruction });
  mockReadProposal.mockResolvedValue({
    kind: "agent", operation: "update", resource_id: row.agentId, status: "pending",
    diff: { system_prompt: { before: agent.system_prompt, after: agent.system_prompt + "\n\nInclude a short example." } },
  });
  expect((await post(input)).status).toBe(409);
  expect(mockUpdate).not.toHaveBeenCalled();
  expect(mockPropose).not.toHaveBeenCalled();
});

it("dismisses without a write to either target", async () => {
  expect((await post(await decision("dismiss"))).status).toBe(200);
  expect(mockUpdate.mock.calls[0][1].$set).toEqual({ status: "dismissed" });
  expect(mockAppend).not.toHaveBeenCalled();
  expect(mockPropose).not.toHaveBeenCalled();
});
