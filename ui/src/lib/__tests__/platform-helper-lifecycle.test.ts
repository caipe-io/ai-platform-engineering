/** @jest-environment node */

import { createHash } from "node:crypto";
import {
  archiveInactiveHelperConversations, HELPER_LIFECYCLE_SWEEP_INTERVAL_MS, mutateHelperTrash, purgeExpiredHelperTrash,
  recordActiveHelperTurn, sweepHelperConversationLifecycle,
} from "@/lib/platform-helper-lifecycle.server";

const mockCollection = jest.fn();
const mockRetention = jest.fn();
jest.mock("@/lib/mongodb", () => ({ getCollection: (name: string) => mockCollection(name) }));
jest.mock("@/lib/platform-mcp/helper-settings.server", () => ({
  getPlatformHelperRetentionDays: () => mockRetention(),
}));
jest.mock("@/lib/agent-mutation-lock", () => ({
  withResourceMutationLock: (_collection: string, _key: string, _message: string,
    operation: (guard: { runExclusive: (effect: () => unknown) => unknown }) => unknown) =>
    operation(Object.assign(async () => {}, { runExclusive: (effect: () => unknown) => effect() })),
}));

const subject = "example-owner";
const conversation_id = "3a6fa337-6dcc-49d9-a8c3-42b5ee6def09";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const thread = `platform-helper-${digest(`${subject}\0${conversation_id}`)}`;
const scope = { _id: thread, subject, conversation_id };
const now = new Date("2026-08-08T15:00:00Z");
const first = new Date("2026-02-01T10:00:00Z");
const activity = new Date("2026-05-09T15:00:00Z");
const expired = new Date("2026-07-31T15:00:00Z");
const archived = { ...scope, created_at: first, updated_at: activity, deleted_at: expired };
const collections = {
  platform_helper_conversations: {
    findOne: jest.fn(), insertOne: jest.fn(), updateOne: jest.fn(), updateMany: jest.fn(), find: jest.fn(),
  },
  platform_helper_history: { aggregate: jest.fn(), updateMany: jest.fn(), deleteMany: jest.fn(), find: jest.fn(), findOne: jest.fn() },
  platform_helper_turn_tickets: { deleteMany: jest.fn() },
  platform_helper_checkpoints: { deleteMany: jest.fn() },
  platform_helper_checkpoints_writes: { deleteMany: jest.fn() },
  platform_helper_attachment_blobs: { deleteMany: jest.fn() },
  execution_thread_leases: { updateOne: jest.fn() },
  platform_helper_conversation_locks: { updateOne: jest.fn() },
};
const manifests = collections.platform_helper_conversations;
const turns = collections.platform_helper_history;
const leases = collections.execution_thread_leases;

beforeEach(() => {
  jest.resetAllMocks();
  jest.useFakeTimers({ now });
  mockCollection.mockImplementation((name: keyof typeof collections) => Promise.resolve(collections[name]));
  mockRetention.mockResolvedValue(90);
  turns.aggregate.mockReturnValue({ toArray: async () => [] });
  manifests.updateOne.mockResolvedValue({ matchedCount: 1 });
  manifests.findOne.mockResolvedValue(archived);
  manifests.find.mockReturnValue({ toArray: async () => [archived] });
});

afterEach(() => jest.useRealTimers());

it("seeds legacy history from the latest turn activity and uses the configured inactivity cutoff", async () => {
  turns.aggregate.mockReturnValue({ toArray: async () => [{ _id: conversation_id, created_at: first, updated_at: activity }] });
  mockRetention.mockResolvedValue(45);
  await archiveInactiveHelperConversations(subject);

  expect(turns.aggregate).toHaveBeenCalledWith(expect.arrayContaining([{ $match: { subject, lifecycle_managed: null } }]));
  expect(manifests.updateOne).toHaveBeenCalledWith(
    { _id: thread }, {
      $setOnInsert: { subject, conversation_id }, $min: { created_at: first }, $max: { updated_at: activity },
    }, { upsert: true },
  );
  expect(turns.updateMany).toHaveBeenCalledWith(
    { subject, conversation_id, lifecycle_managed: null, updated_at: { $lte: activity } }, { $set: { lifecycle_managed: true } },
  );
  expect(manifests.updateMany).toHaveBeenCalledWith({
    subject, deleted_at: { $exists: false }, purged: { $ne: true }, updated_at: { $lte: new Date("2026-06-24T15:00:00Z") },
  }, { $set: { deleted_at: now } });
});

it("blocks an archived conversation from accepting a turn and resets inactivity when restored", async () => {
  const insert = jest.fn();
  await expect(recordActiveHelperTurn(subject, conversation_id, now, insert)).rejects.toMatchObject({ statusCode: 409 });
  expect(manifests.updateMany).toHaveBeenCalledWith(expect.objectContaining({
    subject, conversation_id, updated_at: { $lte: new Date("2026-05-10T15:00:00Z") },
  }), { $set: { deleted_at: now } });
  expect(insert).not.toHaveBeenCalled();

  await mutateHelperTrash(subject, conversation_id, "restore");
  expect(manifests.updateOne).toHaveBeenCalledWith(
    { ...scope, deleted_at: expired }, { $set: { updated_at: now }, $unset: { deleted_at: "" } },
  );
});

it("scopes the mutation to the authenticated subject and makes another user's record look missing", async () => {
  manifests.findOne.mockResolvedValue(null);
  await expect(mutateHelperTrash("different-user", conversation_id, "purge")).rejects.toMatchObject({ statusCode: 404 });
  expect(manifests.findOne).toHaveBeenCalledWith({
    subject: "different-user", conversation_id,
    _id: `platform-helper-${digest(`different-user\0${conversation_id}`)}`,
  });
  expect(leases.updateOne).not.toHaveBeenCalled();
  expect(turns.deleteMany).not.toHaveBeenCalled();
});

it("fences the private runtime before clearing its transcript, checkpoints, writes, images, and pending tickets", async () => {
  await mutateHelperTrash(subject, conversation_id, "purge");

  expect(leases.updateOne).toHaveBeenCalledWith({
    _id: digest(`platform_helper_checkpoints\0${thread}`), active_run: null,
  }, { $set: { execution_owner: "platform_helper_deleted" } }, { upsert: true });
  expect(leases.updateOne.mock.invocationCallOrder[0]).toBeLessThan(turns.deleteMany.mock.invocationCallOrder[0]);
  expect(turns.deleteMany).toHaveBeenCalledWith({ subject, conversation_id });
  expect(collections.platform_helper_turn_tickets.deleteMany).toHaveBeenCalledWith({ subject, conversation_id });
  expect(collections.platform_helper_checkpoints.deleteMany).toHaveBeenCalledWith({ thread_id: thread });
  expect(collections.platform_helper_checkpoints_writes.deleteMany).toHaveBeenCalledWith({ thread_id: thread });
  expect(collections.platform_helper_attachment_blobs.deleteMany).toHaveBeenCalledWith({ scope: thread });
  expect(manifests.updateOne).toHaveBeenCalledWith({ ...scope, purging: true }, {
    $set: { purged: true }, $unset: { purging: "", deleted_at: "", created_at: "", updated_at: "" },
  });
});

it("does not clear data while a runtime owns the thread", async () => {
  leases.updateOne.mockRejectedValue({ code: 11000 });
  await expect(mutateHelperTrash(subject, conversation_id, "purge")).rejects.toMatchObject({ statusCode: 409 });
  expect(turns.deleteMany).not.toHaveBeenCalled();
  expect(manifests.updateOne).toHaveBeenCalledTimes(1);
});

it("rechecks the Trash cutoff before cleanup so a concurrently restored chat survives", async () => {
  const cutoff = new Date("2026-08-01T15:00:00Z");
  manifests.updateOne.mockResolvedValue({ matchedCount: 0 });
  await purgeExpiredHelperTrash(subject, cutoff);
  expect(manifests.updateOne).toHaveBeenCalledWith(
    { _id: thread, subject, $or: [{ purging: true }, { deleted_at: { $lte: cutoff } }], purged: { $ne: true } },
    { $set: { purging: true } },
  );
  expect(leases.updateOne).not.toHaveBeenCalled();
  expect(turns.deleteMany).not.toHaveBeenCalled();
});

it("retries an already-claimed manual purge within the retention window", async () => {
  const cutoff = new Date("2026-08-01T15:00:00Z");
  manifests.find.mockReturnValue({ toArray: async () => [{ ...archived, deleted_at: now, purging: true }] });
  await purgeExpiredHelperTrash(subject, cutoff);
  expect(manifests.find).toHaveBeenCalledWith({
    subject, $or: [{ purging: true }, { deleted_at: { $lte: cutoff } }], purged: { $ne: true },
  });
  expect(turns.deleteMany).toHaveBeenCalledWith({ subject, conversation_id });
});

it("sweeps bounded oldest-first batches and atomically claims a single run per interval", async () => {
  const legacyLimit = jest.fn().mockReturnValue({ toArray: async () => [{ subject, conversation_id }] });
  const archiveLimit = jest.fn().mockReturnValue({ toArray: async () => [scope] });
  const purgeLimit = jest.fn().mockReturnValue({ toArray: async () => [archived] });
  turns.find.mockReturnValue({ sort: () => ({ limit: legacyLimit }) });
  manifests.find.mockReturnValueOnce({ sort: () => ({ limit: archiveLimit }) })
    .mockReturnValueOnce({ sort: () => ({ limit: purgeLimit }) });
  const slot = Math.floor(now.getTime() / HELPER_LIFECYCLE_SWEEP_INTERVAL_MS);
  const cadence = collections.platform_helper_conversation_locks;
  cadence.updateOne.mockResolvedValueOnce({ matchedCount: 1 }).mockRejectedValueOnce({ code: 11000 });

  await sweepHelperConversationLifecycle();
  await sweepHelperConversationLifecycle();

  expect(cadence.updateOne).toHaveBeenCalledWith(
    { _id: "lifecycle-sweep-cadence", slot: { $lt: slot } }, { $set: { slot } }, { upsert: true },
  );
  expect(legacyLimit).toHaveBeenCalledWith(100);
  expect(archiveLimit).toHaveBeenCalledWith(100);
  expect(purgeLimit).toHaveBeenCalledWith(100);
  expect(manifests.updateMany).toHaveBeenCalledWith(expect.objectContaining({ _id: { $in: [thread] } }), { $set: { deleted_at: now } });
  expect(turns.deleteMany).toHaveBeenCalledTimes(1);
});

it("skips acquiring a sweep slot on installations without any Helper history", async () => {
  manifests.findOne.mockResolvedValue(null);
  turns.findOne.mockResolvedValue(null);
  await sweepHelperConversationLifecycle();
  expect(collections.platform_helper_conversation_locks.updateOne).not.toHaveBeenCalled();
  expect(mockRetention).not.toHaveBeenCalled();
});
