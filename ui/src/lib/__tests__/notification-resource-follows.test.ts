/** @jest-environment node */

import { listFollowedResources } from "@/lib/notifications/resource-follows.server";

const mockSubjects = jest.fn();
const mockReadConversation = jest.fn();

jest.mock("@/lib/mongodb", () => ({
  getCollection: jest.fn(async (name: string) => {
    if (name === "notification_resource_follows") return { find: mockSubjects };
    if (name === "conversations") return { findOne: mockReadConversation };
    throw new Error(`Unexpected collection ${name}`);
  }),
}));

it("returns current names only for followed chats still owned by the current user", async () => {
  mockSubjects.mockReturnValue({
    map: () => ({ toArray: async () => ["example-owned", "example-shared", "example-deleted"] }),
  });
  mockReadConversation.mockImplementation(async ({ _id }: { _id: string }) => ({
    _id,
    title: `Title for ${_id}`,
    owner_id: _id === "example-shared" ? "other@example.test" : "user@example.test",
    owner_subject: _id === "example-shared" ? "other-user" : "example-user",
    deleted_at: _id === "example-deleted" ? new Date() : undefined,
  }));

  await expect(listFollowedResources("example-user", "conversation", "user@example.test")).resolves.toEqual([
    { id: "example-owned", name: "Title for example-owned" },
  ]);
  expect(mockSubjects).toHaveBeenCalledWith({ subject: "example-user", type: "conversation", enabled: true });
});
