import type { Collection } from "mongodb";

import { withResourceMutationLock, type MutationLockGuard } from "@/lib/agent-mutation-lock";
import { ApiError } from "@/lib/api-error";
import { opaqueSecretDigest } from "@/lib/auth/opaque-secret";
import { chatTrashPurgeCutoff } from "@/lib/chat-trash-retention";
import { getCollection } from "@/lib/mongodb";
import { getPlatformHelperRetentionDays } from "@/lib/platform-mcp/helper-settings.server";

export const HELPER_CONVERSATION_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
export const HELPER_TRASH_KIND = "platform-helper";
export const HELPER_TURNS = "platform_helper_history";
export const HELPER_LIFECYCLE_SWEEP_INTERVAL_MS = 5 * 60_000;

const CONVERSATIONS = "platform_helper_conversations";
const LOCKS = "platform_helper_conversation_locks";
const CHECKPOINTS = "platform_helper_checkpoints";
const DAY_MS = 86_400_000;
const SWEEP_BATCH_SIZE = 100;
const BUSY_MESSAGE = "This Helper chat is busy. Try again shortly.";

type ConversationActivity = { created_at: Date; updated_at: Date };
export type HelperConversation = ConversationActivity & {
  _id: string;
  subject: string;
  conversation_id: string;
  deleted_at?: Date;
  purging?: boolean;
  purged?: boolean;
};

function conversationKey(subject: string, conversationId: string) {
  // This is the native checkpoint thread ID used by PlatformHelperTurn.session_id.
  return `platform-helper-${opaqueSecretDigest(`${subject}\0${conversationId}`)}`;
}

export function helperHistoryId(conversationId: string) {
  if (!HELPER_CONVERSATION_ID.test(conversationId)) throw new ApiError("Helper conversation not found.", 404);
  return conversationId.toLowerCase();
}

export function helperConversationCollection() {
  return getCollection<HelperConversation>(CONVERSATIONS);
}

function withHelperConversationMutation<T>(
  key: string, operation: Parameters<typeof withResourceMutationLock<T>>[3],
) {
  return withResourceMutationLock(LOCKS, key, BUSY_MESSAGE, operation, { leaseMs: 60_000 });
}

async function runHelperWrite<T>(guard: MutationLockGuard, write: () => Promise<T>): Promise<T> {
  // Helper writes use local, scoped Mongo operations with retryable predicates.
  const outcome = await guard.runExclusive(async () => {
    try {
      return { value: await write() } as const;
    } catch (error) {
      return { error } as const;
    }
  });
  if ("error" in outcome) throw outcome.error;
  return outcome.value;
}

async function readLegacyActivity(subject: string, conversationId?: string) {
  const turns = await getCollection(HELPER_TURNS);
  // Only old turn records need to seed conversation activity. Legacy writes
  // from an older replica remain discoverable until that replica rolls over.
  return turns.aggregate<ConversationActivity & { _id: string }>([
    { $match: { subject, ...(conversationId && { conversation_id: conversationId }), lifecycle_managed: null } },
    { $group: { _id: "$conversation_id", created_at: { $min: "$created_at" }, updated_at: { $max: "$updated_at" } } },
  ]).toArray();
}

function duplicateKey(error: unknown) {
  return (error as { code?: number } | null)?.code === 11000;
}

function inactivityCutoff(now: Date, retentionDays: number) {
  return new Date(Math.max(-8_640_000_000_000_000, now.getTime() - retentionDays * DAY_MS));
}

async function seedLegacyConversation(
  conversations: Collection<HelperConversation>, subject: string, activity: ConversationActivity & { _id: string },
) {
  const { _id: conversation_id, created_at, updated_at } = activity;
  const _id = conversationKey(subject, conversation_id);
  try {
    await conversations.updateOne(
      { _id },
      { $setOnInsert: { subject, conversation_id }, $min: { created_at }, $max: { updated_at } },
      { upsert: true },
    );
  } catch (error) {
    if (!duplicateKey(error)) throw error;
    await conversations.updateOne({ _id, subject, conversation_id }, { $min: { created_at }, $max: { updated_at } });
  }
  const turns = await getCollection(HELPER_TURNS);
  // A turn created or completed during the scan is eligible for the next pass.
  await turns.updateMany(
    { subject, conversation_id, lifecycle_managed: null, updated_at: { $lte: updated_at } },
    { $set: { lifecycle_managed: true } },
  );
}

export async function archiveInactiveHelperConversations(subject: string, conversationId?: string) {
  const conversations = await helperConversationCollection();
  const [legacy, retentionDays] = await Promise.all([
    readLegacyActivity(subject, conversationId),
    getPlatformHelperRetentionDays(),
  ]);
  for (const activity of legacy) await seedLegacyConversation(conversations, subject, activity);

  const now = new Date();
  const cutoff = inactivityCutoff(now, retentionDays);
  await conversations.updateMany(
    { subject, ...(conversationId && { conversation_id: conversationId }), deleted_at: { $exists: false }, purged: { $ne: true },
      updated_at: { $lte: cutoff } },
    { $set: { deleted_at: now } },
  );
}

export async function recordActiveHelperTurn(
  subject: string, conversation_id: string, now: Date, insert: () => Promise<void>,
) {
  const _id = conversationKey(subject, conversation_id);
  const result = await withHelperConversationMutation(_id, async (guard) => {
    await archiveInactiveHelperConversations(subject, conversation_id);
    const conversations = await helperConversationCollection();
    return runHelperWrite(guard, async () => {
      const existing = await conversations.findOne({ _id, subject, conversation_id });
      if (existing?.purged) return "purged";
      if (existing?.deleted_at) return "archived";
      if (existing) {
        const touched = await conversations.updateOne(
          { _id, subject, conversation_id, deleted_at: { $exists: false }, purged: { $ne: true } },
          { $max: { updated_at: now } },
        );
        if (!touched.matchedCount) return "archived";
      } else {
        await conversations.insertOne({ _id, subject, conversation_id, created_at: now, updated_at: now });
      }
      try {
        await insert();
      } catch (error) {
        if (duplicateKey(error)) return "duplicate";
        throw error;
      }
      return "saved";
    });
  });
  if (result === "purged") throw new ApiError("This Helper chat was permanently deleted. Start a new chat to continue.", 404);
  if (result === "archived") throw new ApiError("Restore this Helper chat from Trash before sending another message.", 409);
  if (result === "duplicate") throw new ApiError("This helper turn has already been submitted.", 409);
}

export async function touchHelperConversation(subject: string, conversation_id: string, updated_at: Date) {
  const conversations = await helperConversationCollection();
  await conversations.updateOne(
    { _id: conversationKey(subject, conversation_id), subject, conversation_id,
      deleted_at: { $exists: false }, purged: { $ne: true } },
    { $max: { updated_at } },
  );
}

export async function assertActiveHelperConversation(subject: string, conversation_id: string, allowNew = false) {
  await archiveInactiveHelperConversations(subject, conversation_id);
  const conversations = await helperConversationCollection();
  const row = await conversations.findOne({
    _id: conversationKey(subject, conversation_id), subject, conversation_id,
  }, { projection: { _id: 1, purged: 1, deleted_at: 1 } });
  if ((!row && !allowNew) || row?.purged) throw new ApiError("Helper conversation not found.", 404);
  if (row?.deleted_at) throw new ApiError("Restore this Helper chat from Trash before continuing.", 409);
}

export async function mutateHelperTrash(subject: string, id: string, action: "archive" | "restore" | "purge") {
  const conversation_id = helperHistoryId(id);
  const _id = conversationKey(subject, conversation_id);
  const scope = { _id, subject, conversation_id };
  await archiveInactiveHelperConversations(subject, conversation_id);
  const conversations = await helperConversationCollection();
  const removed = await withHelperConversationMutation(_id, async (guard) => {
    const existing = await conversations.findOne(scope);
    if (!existing || existing.purged) throw new ApiError("Helper conversation not found.", 404);
    if (existing.purging && action !== "purge") throw new ApiError("This Helper chat is being permanently deleted.", 409);
    if (action === "archive" && existing.deleted_at) return;
    if (action !== "archive" && !existing.deleted_at) throw new ApiError("Helper conversation is not in Trash.", 400);
    const now = new Date();
    const match = { ...scope, deleted_at: existing.deleted_at ?? { $exists: false as const } };
    if (action === "restore") {
      await runHelperWrite(guard, () => conversations.updateOne(
        match, { $set: { updated_at: now }, $unset: { deleted_at: "" } },
      ));
    } else if (action === "archive") {
      await runHelperWrite(guard, () => conversations.updateOne(match, { $set: { deleted_at: now } }));
    } else {
      await runHelperWrite(guard, () => conversations.updateOne(match, { $set: { purging: true } }));
      return existing;
    }
  });
  if (removed) await finishHelperPurge(removed);
  return { _id: conversation_id, ...(action === "restore" ? { is_archived: false } : { deleted: true, permanent: action === "purge" }) };
}

async function finishHelperPurge({ _id, subject, conversation_id }: HelperConversation) {
  // Dynamic Agents claims this same native lease before it can write. A
  // permanent owner fence also rejects delayed tickets received after cleanup.
  const leases = await getCollection<{ _id: string }>("execution_thread_leases");
  try {
    await leases.updateOne(
      { _id: opaqueSecretDigest(`${CHECKPOINTS}\0${_id}`), active_run: null },
      { $set: { execution_owner: "platform_helper_deleted" } },
      { upsert: true },
    );
  } catch (error) {
    if (!duplicateKey(error)) throw error;
    throw new ApiError(BUSY_MESSAGE, 409);
  }

  const [turns, checkpoints, writes, blobs, tickets, conversations] = await Promise.all([
    getCollection(HELPER_TURNS),
    getCollection(CHECKPOINTS),
    getCollection(`${CHECKPOINTS}_writes`),
    getCollection("platform_helper_attachment_blobs"),
    getCollection("platform_helper_turn_tickets"),
    helperConversationCollection(),
  ]);
  // A cleanup failure retains ownership and the purging state for a retry.
  await Promise.all([
    turns.deleteMany({ subject, conversation_id }),
    checkpoints.deleteMany({ thread_id: _id }),
    writes.deleteMany({ thread_id: _id }),
    blobs.deleteMany({ scope: _id }),
    tickets.deleteMany({ subject, conversation_id }),
  ]);
  await conversations.updateOne(
    { _id, subject, conversation_id, purging: true },
    { $set: { purged: true }, $unset: { purging: "", deleted_at: "", created_at: "", updated_at: "" } },
  );
}

export async function purgeExpiredHelperTrash(subject: string, cutoff: Date) {
  const conversations = await helperConversationCollection();
  const eligible = await conversations.find({ subject, ...helperPurgeCandidates(cutoff) }).toArray();
  await purgeEligibleHelperRows(conversations, eligible, cutoff);
}

function helperPurgeCandidates(cutoff: Date) {
  return { $or: [{ purging: true }, { deleted_at: { $lte: cutoff } }], purged: { $ne: true } };
}

async function purgeEligibleHelperRows(conversations: Collection<HelperConversation>, eligible: HelperConversation[], cutoff: Date) {
  for (const row of eligible) {
    try {
      const removed = await withHelperConversationMutation(row._id, async (guard) => {
        const marking = await runHelperWrite(guard, () => conversations.updateOne(
          { _id: row._id, subject: row.subject, ...helperPurgeCandidates(cutoff) },
          { $set: { purging: true } },
        ));
        return marking.matchedCount === 1;
      });
      if (removed) await finishHelperPurge(row);
    } catch (error) {
      if (!(error instanceof ApiError && error.statusCode === 409)) {
        console.error("[Trash] Automatic Helper chat purge failed; will retry on a later listing", error);
      }
    }
  }
}

export async function sweepHelperConversationLifecycle(): Promise<void> {
  const [conversations, turns] = await Promise.all([
    helperConversationCollection(), getCollection<{ subject: string; conversation_id: string }>(HELPER_TURNS),
  ]);
  if (!await conversations.findOne({}, { projection: { _id: 1 } }) &&
      !await turns.findOne({ lifecycle_managed: null }, { projection: { _id: 1 } })) return;

  try {
    await withHelperConversationMutation("lifecycle-sweep", async (guard) => {
      const slots = await getCollection<{ _id: string; slot: number }>(LOCKS);
      const slot = Math.floor(Date.now() / HELPER_LIFECYCLE_SWEEP_INTERVAL_MS);
      try {
        await slots.updateOne({ _id: "lifecycle-sweep-cadence", slot: { $lt: slot } }, { $set: { slot } }, { upsert: true });
      } catch (error) {
        if (duplicateKey(error)) return;
        throw error;
      }

      const retentionDays = await getPlatformHelperRetentionDays();
      const legacy = await turns.find({ lifecycle_managed: null }, { projection: { subject: 1, conversation_id: 1 } })
        .sort({ updated_at: 1 }).limit(SWEEP_BATCH_SIZE).toArray();
      const ownedIds = new Map(legacy.map((turn) => [conversationKey(turn.subject, turn.conversation_id), turn]));
      for (const { subject, conversation_id } of ownedIds.values()) {
        await guard();
        for (const activity of await readLegacyActivity(subject, conversation_id)) {
          await seedLegacyConversation(conversations, subject, activity);
        }
      }

      const now = new Date();
      const active = { deleted_at: { $exists: false as const }, purged: { $ne: true },
        updated_at: { $lte: inactivityCutoff(now, retentionDays) } };
      const inactive = await conversations.find(active, { projection: { _id: 1 } })
        .sort({ updated_at: 1 }).limit(SWEEP_BATCH_SIZE).toArray();
      if (inactive.length) {
        await guard();
        await conversations.updateMany({ ...active, _id: { $in: inactive.map((row) => row._id) } }, { $set: { deleted_at: now } });
      }

      const cutoff = chatTrashPurgeCutoff(now.getTime());
      const eligible = await conversations.find(helperPurgeCandidates(cutoff))
        .sort({ deleted_at: 1 }).limit(SWEEP_BATCH_SIZE).toArray();
      await guard();
      await purgeEligibleHelperRows(conversations, eligible, cutoff);
    });
  } catch (error) {
    if (!(error instanceof ApiError && error.statusCode === 409)) throw error;
  }
}
