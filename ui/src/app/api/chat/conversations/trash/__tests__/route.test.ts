/** @jest-environment node */
import { NextRequest, NextResponse } from "next/server";

import { GET } from "../route";

const mockFind = jest.fn();
const mockCount = jest.fn();
const mockFilter = jest.fn();
const mockHelperTrash = jest.fn();
const mockAuthSession = jest.fn();

jest.mock("@/lib/api-middleware", () => ({
  ApiError: jest.requireActual("@/lib/api-error").ApiError,
  withErrorHandler: (handler: unknown) => handler,
  withAuth: (request: NextRequest, handler: (...args: unknown[]) => unknown) =>
    handler(request, { email: "example@example.test" }, mockAuthSession()),
  getPaginationParams: (request: NextRequest) => {
    const page = Number(request.nextUrl.searchParams.get("page") ?? 1);
    return { page, pageSize: 2, skip: (page - 1) * 2 };
  },
  paginatedResponse: (items: unknown[], total: number, page: number, pageSize: number) =>
    NextResponse.json({ items, total, page, pageSize }),
}));
jest.mock("@/lib/mongodb", () => ({
  isMongoDBConfigured: true,
  getCollection: async () => ({ find: mockFind, countDocuments: mockCount }),
}));
jest.mock("@/lib/rbac/conversation-implicit-authz", () => ({
  conversationVisibilityCandidateQuery: () => ({}),
  filterConversationsByImplicitOrExplicitPermission: (...args: unknown[]) => mockFilter(...args),
  getDirectSharingAccessConversationIds: async () => [],
}));
jest.mock("@/lib/platform-helper-history.server", () => ({
  requireHelperBrowserActor: (_request: NextRequest, _user: unknown, session: { sub: string }) => ({ subject: session.sub }),
  listHelperTrash: (...args: unknown[]) => mockHelperTrash(...args),
}));
jest.mock("../../delete-permanently", () => ({ deleteConversationsPermanently: jest.fn() }));

const deleted_at = new Date("2026-08-01T12:00:00Z");
const regular = { _id: "d070e9c1-ca89-4c5d-894b-61ab3f52bc08", title: "Regular chat", deleted_at };
const helper = { ...regular, kind: "platform-helper", title: "Helper chat" };
const older = { _id: "example-older", title: "Older chat", deleted_at: new Date(deleted_at.getTime() - 1) };

beforeEach(() => {
  jest.resetAllMocks();
  mockAuthSession.mockReturnValue({ authMethod: "session", sub: "example-subject" });
  mockFind.mockImplementation((query) => "owner_id" in query ? { toArray: async () => [] } : {
    sort: () => ({ skip: (skip: number) => ({ limit: (limit: number) => ({
      toArray: async () => [regular, older].slice(skip, skip + limit),
    }) }) }),
  });
  mockCount.mockResolvedValue(2);
  mockHelperTrash.mockResolvedValue({ items: [helper], total: 1 });
  mockFilter.mockImplementation(async (_session, _email, items) => items);
});

it("paginates merged regular and Helper rows with colliding IDs and checks regular chat permissions", async () => {
  const first = await GET(new NextRequest("https://example.test/api/chat/conversations/trash"));
  const second = await GET(new NextRequest("https://example.test/api/chat/conversations/trash?page=2"));
  expect(first.headers.get("Cache-Control")).toBe("private, no-store");
  expect(await first.json()).toMatchObject({
    items: [{ _id: regular._id, title: "Regular chat" }, { _id: regular._id, kind: "platform-helper" }], total: 3,
  });
  expect(await second.json()).toMatchObject({ items: [{ _id: older._id }], total: 3 });
  expect(mockHelperTrash).toHaveBeenNthCalledWith(1, "example-subject", expect.any(Date), 2);
  expect(mockHelperTrash).toHaveBeenNthCalledWith(2, "example-subject", expect.any(Date), 4);
  expect(mockFilter.mock.calls.map((call) => call[2])).toEqual([[regular], [older]]);
});

it("keeps private Helper rows out of the shared endpoint for bearer callers", async () => {
  mockAuthSession.mockReturnValue({ authMethod: "bearer", sub: "example-subject" });
  const response = await GET(new NextRequest("https://example.test/api/chat/conversations/trash"));
  expect(await response.json()).toMatchObject({ items: [{ _id: regular._id }, { _id: older._id }], total: 2 });
  expect(mockHelperTrash).not.toHaveBeenCalled();
});
