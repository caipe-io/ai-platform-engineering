/** @jest-environment node */
import { NextRequest } from "next/server";
import { DELETE, PUT } from "../route";
import { POST } from "../restore/route";

const mockFind = jest.fn();
const mockUpdate = jest.fn();
const mockPermission = jest.fn();
const mockOwner = jest.fn();
const mockTrash = jest.fn();
const mockHelperActor = jest.fn();
jest.mock("@/lib/mongodb", () => ({ isMongoDBConfigured: true,
  getCollection: async () => ({ findOne: mockFind, updateOne: mockUpdate }),
}));
jest.mock("@/lib/api-middleware", () => ({
  ApiError: jest.requireActual("@/lib/api-error").ApiError,
  withAuth: (request: NextRequest, handler: (...args: unknown[]) => unknown) => handler(request, { email: "viewer@example.test" }, { sub: "viewer" }),
  withErrorHandler: (handler: (...args: unknown[]) => Promise<Response>) => async (...args: unknown[]) => {
    try { return await handler(...args); }
    catch (error) { return Response.json({ error: (error as Error).message }, { status: (error as { statusCode: number }).statusCode }); }
  },
  validateConversationId: () => true,
  successResponse: (data: unknown) => Response.json({ success: true, data }),
}));
jest.mock("@/lib/rbac/conversation-implicit-authz", () => ({
  isImplicitConversationOwner: (...args: unknown[]) => mockOwner(...args),
  requireConversationResourcePermission: (...args: unknown[]) => mockPermission(...args),
}));
jest.mock("../../delete-permanently", () => ({ deleteConversationsPermanently: jest.fn() }));
jest.mock("@/lib/platform-helper-history.server", () => ({
  requireHelperBrowserActor: (...args: unknown[]) => mockHelperActor(...args),
}));
jest.mock("@/lib/platform-helper-lifecycle.server", () => ({
  HELPER_TRASH_KIND: "platform-helper", mutateHelperTrash: (...args: unknown[]) => mockTrash(...args),
}));

const original = { _id: "shared-chat", owner_id: "owner@example.test", participants: [{ type: "agent", id: "original-agent" }],
  sharing: { shared_with: ["viewer@example.test"] } };
const update = (body: unknown) => PUT(new NextRequest("https://example.test/api/chat/conversations/shared-chat", {
  method: "PUT", body: JSON.stringify(body),
}), { params: Promise.resolve({ id: "shared-chat" }) });

beforeEach(() => {
  jest.clearAllMocks();
  mockFind.mockResolvedValue(original);
  mockPermission.mockResolvedValue(undefined);
  mockOwner.mockReturnValue(false);
  mockUpdate.mockResolvedValue({ matchedCount: 1 });
  mockHelperActor.mockReturnValue({ subject: "example-owner" });
});

it.each([
  [DELETE, "DELETE", "?kind=platform-helper", "archive"],
  [DELETE, "DELETE", "?kind=platform-helper&permanent=true", "purge"],
  [POST, "POST", "/restore?kind=platform-helper", "restore"],
] as const)("dispatches Helper Trash mutations by namespace after browser authorization", async (handler, method, query, action) => {
  const id = "94f1d132-83a9-43b4-978f-7ce818391733";
  const response = await handler(new NextRequest(`https://example.test/api/chat/conversations/${id}${query}`, { method }), {
    params: Promise.resolve({ id }),
  });
  expect(response.status).toBe(200);
  expect(mockHelperActor).toHaveBeenCalled();
  expect(mockTrash).toHaveBeenCalledWith("example-owner", id, action);
  expect(mockFind).not.toHaveBeenCalled();
  expect(mockPermission).not.toHaveBeenCalled();
});

it.each([
  { participants: [{ type: "agent", id: "other-agent" }] }, { participants: [] },
  { participants: [{ type: "agent", id: "original-agent" }, { type: "agent", id: "other-agent" }] },
])("rejects replacing or removing an existing conversation's agent (%j)", async ({ participants }) => {
  const response = await update({ participants, title: "replacement" });
  expect(response.status).toBe(409);
  expect(mockPermission).toHaveBeenCalledWith(expect.any(Object), "viewer@example.test", original, "write");
  expect(mockUpdate).not.toHaveBeenCalled();
});

it("preserves normal metadata editing without changing history, sharing, or agent", async () => {
  const response = await update({ title: "New title", is_pinned: true });
  expect(response.status).toBe(200);
  expect(mockUpdate).toHaveBeenCalledWith({ _id: "shared-chat" }, { $set: {
    title: "New title", title_manually_set: true, is_pinned: true, updated_at: expect.any(Date),
  } });
});

it("conditions an automatic title on both the previous value and absence of a manual rename", async () => {
  mockOwner.mockReturnValue(true);
  expect((await update({ title: "Review schedule", expected_title: "Show the schedule" })).status).toBe(200);
  expect(mockUpdate).toHaveBeenCalledWith({
    _id: "shared-chat", title: "Show the schedule", title_manually_set: { $ne: true },
  }, { $set: { title: "Review schedule", updated_at: expect.any(Date) } });
});

it("reports a conflict when a manual rename wins the automatic write", async () => {
  mockOwner.mockReturnValue(true);
  mockUpdate.mockResolvedValue({ matchedCount: 0 });
  expect((await update({ title: "Review schedule", expected_title: "Show the schedule" })).status).toBe(409);
});

it("does not let an editor apply a title automatically", async () => {
  expect((await update({ title: "Review schedule", expected_title: "Show the schedule" })).status).toBe(403);
  expect(mockUpdate).not.toHaveBeenCalled();
});

it.each([
  { expected_title: { $ne: null }, title: "Review schedule" },
  { expected_title: "Show the schedule", title: "" },
  { expected_title: "Show the schedule", title: "Review schedule", is_archived: true },
])("rejects invalid conditional title fields (%j)", async body => {
  mockOwner.mockReturnValue(true);
  expect((await update(body)).status).toBe(400);
  expect(mockUpdate).not.toHaveBeenCalled();
});
