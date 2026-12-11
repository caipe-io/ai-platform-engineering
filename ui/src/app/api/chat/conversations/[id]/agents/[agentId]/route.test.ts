/** @jest-environment node */
import { NextRequest, NextResponse } from "next/server";
import { DELETE } from "./route";

const mockRead = jest.fn();
const mockOwner = jest.fn();
const mockUpdate = jest.fn();
const mockStatus = jest.fn();
const mockDeleteParticipant = jest.fn();
jest.mock("@/app/api/v1/chat/_stream-auth", () => ({ authenticateChatStreamRequest: async () => ({ subject: "owner", email: "owner@example.test" }) }));
jest.mock("@/app/api/v1/chat/_conversation-authz", () => ({ authorizeConversationReadAccess: (...args: unknown[]) => mockRead(...args) }));
jest.mock("@/lib/rbac/conversation-implicit-authz", () => ({ isImplicitConversationOwner: (...args: unknown[]) => mockOwner(...args) }));
jest.mock("@/lib/rbac/conversation-participants", () => ({ deleteConversationParticipant: (...args: unknown[]) => mockDeleteParticipant(...args) }));
jest.mock("@/lib/harness-gateway", () => ({ getHarnessConversationStatus: (...args: unknown[]) => mockStatus(...args) }));
jest.mock("@/lib/agentic-apps/assistant-stream", () => ({ findAgenticAppAssistantStream: () => null }));
jest.mock("@/lib/mongodb", () => ({ getCollection: async () => ({ updateOne: mockUpdate }) }));
jest.mock("@/lib/api-middleware", () => {
  const { ApiError } = jest.requireActual("@/lib/api-error");
  const { NextResponse } = jest.requireActual("next/server");
  return { ApiError, validateConversationId: () => true, withErrorHandler: (handler: (...args: unknown[]) => Promise<Response>) => async (...args: unknown[]) => {
    try { return await handler(...args); } catch (error) { return NextResponse.json({ error: (error as Error).message }, { status: (error as { statusCode: number }).statusCode || 500 }); }
  } };
});

const conversation = { _id: "chat-example", owner_id: "owner@example.test", client_type: "webui", participants: [{ type: "agent", id: "agent-primary" }] };
const context = (agentId = "agent-helper") => ({ params: Promise.resolve({ id: conversation._id, agentId }) });
const request = () => new NextRequest("https://example.test/api/chat/conversations/chat-example/agents/agent-helper", { method: "DELETE" });

beforeEach(() => {
  jest.resetAllMocks();
  mockRead.mockResolvedValue({ conversation, denial: null });
  mockOwner.mockReturnValue(true);
  mockStatus.mockResolvedValue(null);
  mockUpdate.mockResolvedValue({ modifiedCount: 1 });
  mockDeleteParticipant.mockResolvedValue({ enabled: true, writes: 0, deletes: 1 });
});

it("removes the roster entry before the participant record", async () => {
  const order: string[] = [];
  mockUpdate.mockImplementation(async () => { order.push("roster"); return { modifiedCount: 1 }; });
  mockDeleteParticipant.mockImplementation(async () => { order.push("participant"); return { enabled: true, writes: 0, deletes: 1 }; });
  const response = await DELETE(request(), context());
  expect(response.status).toBe(204);
  expect(mockUpdate).toHaveBeenCalledWith(
    { _id: "chat-example" },
    expect.objectContaining({ $pull: { coordination_agents: { agent_id: "agent-helper" } } }),
  );
  expect(mockDeleteParticipant).toHaveBeenCalledWith("chat-example", "agent-helper");
  expect(order).toEqual(["roster", "participant"]);
});

it("is idempotent when the agent already left", async () => {
  mockUpdate.mockResolvedValue({ modifiedCount: 0 });
  mockDeleteParticipant.mockResolvedValue({ enabled: true, writes: 0, deletes: 0 });
  expect((await DELETE(request(), context())).status).toBe(204);
});

it("only lets the chat owner remove agents", async () => {
  mockOwner.mockReturnValue(false);
  expect((await DELETE(request(), context())).status).toBe(403);
  expect(mockUpdate).not.toHaveBeenCalled();
  expect(mockDeleteParticipant).not.toHaveBeenCalled();
});

it("returns the read denial unchanged", async () => {
  mockRead.mockResolvedValue({ conversation: null, denial: NextResponse.json({ error: "Not found" }, { status: 404 }) });
  expect((await DELETE(request(), context())).status).toBe(404);
});

it("rejects malformed agent IDs", async () => {
  expect((await DELETE(request(), context("agent/../x"))).status).toBe(400);
  expect(mockUpdate).not.toHaveBeenCalled();
});

it("refuses while the primary agent is responding", async () => {
  mockStatus.mockResolvedValue(NextResponse.json({ data: { status: "running" } }));
  expect((await DELETE(request(), context())).status).toBe(409);
  expect(mockUpdate).not.toHaveBeenCalled();
});

it("reports a participant delete failure after the roster entry is gone", async () => {
  mockDeleteParticipant.mockRejectedValue(new Error("OpenFGA unavailable"));
  const spy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  const response = await DELETE(request(), context());
  spy.mockRestore();
  expect(response.status).toBe(503);
  expect(mockUpdate).toHaveBeenCalled();
});
