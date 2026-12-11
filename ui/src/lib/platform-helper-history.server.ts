import type { Collection } from "mongodb";
import type { NextRequest } from "next/server";

import { ApiError, getAuthFromBearerOrSession } from "@/lib/api-middleware";
import { opaqueSecretDigest } from "@/lib/auth/opaque-secret";
import { buildUserContextHeader } from "@/lib/da-proxy";
import { getCollection } from "@/lib/mongodb";
import type { HelperImageMetadata } from "@/lib/platform-helper-attachments.server";
import {
  HELPER_TRASH_KIND, HELPER_TURNS, archiveInactiveHelperConversations, assertActiveHelperConversation,
  helperConversationCollection, helperHistoryId, purgeExpiredHelperTrash, recordActiveHelperTurn, touchHelperConversation,
  type HelperConversation,
} from "@/lib/platform-helper-lifecycle.server";
import { platformActor, requirePlatformMcpEnabled } from "@/lib/platform-changes.server";
import { readPlatformHelperEnabled } from "@/lib/platform-mcp/helper-settings.server";
import { redactPlatformText } from "@/lib/platform-resource-state.server";
import { isPlatformHelperTargetId, type PlatformHelperTargetId } from "@/lib/product-tour-catalog";
import { isPlatformChangeId } from "@/lib/platform-mcp/change-id";
import { originFromNextAuthUrl } from "@/lib/request-origin";
import type { Message } from "@/types/mongodb";

export { HELPER_CONVERSATION_ID } from "@/lib/platform-helper-lifecycle.server";
const REVIEW_PATH = /^\/platform\/changes\/chg_[a-f0-9-]+$/;
const PAGE_SIZE = 30;
const TITLE_PENDING_MS = 30_000;
const QUOTED_SECRET = /("(?:api[_-]?key|(?:access|refresh|private|service)[_-]?token|client[_-]?secret|password|private[_-]?key|authorization|cookie)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi;

export interface HelperReplyPhase {
  content: string;
  changeIds?: string[];
  reviewPaths?: string[];
  showTarget?: PlatformHelperTargetId;
  pendingReview?: { changeId: string; interruptId: string };
  tools?: ({ offset: number; call: number; name: string } | { offset: number; call: number })[];
}

export interface HelperReply extends HelperReplyPhase {
  priorPhases?: HelperReplyPhase[];
}

interface HelperTurn {
  _id: string;
  subject: string;
  conversation_id: string;
  turn_id: string;
  message: string;
  created_at: Date;
  updated_at: Date;
  lifecycle_managed?: boolean;
  attachments?: HelperImageMetadata[];
  reply?: HelperReply;
  title?: string;
}

export function requireHelperBrowserActor(
  request: NextRequest, user: Parameters<typeof platformActor>[0],
  session: Parameters<typeof platformActor>[1],
) {
  // Browser GET requests do not always carry Origin. When supplied, the
  // browser's origin and Fetch Metadata must both identify this application.
  const origin = request.headers.get("origin");
  const fetchSite = request.headers.get("sec-fetch-site");
  const expectedOrigin = originFromNextAuthUrl();
  if (((request.method !== "GET" || origin !== null) && (!expectedOrigin || origin !== expectedOrigin)) ||
      (fetchSite && fetchSite !== "same-origin")) {
    throw new ApiError("Use your browser session on the same origin.", 403);
  }
  if (request.headers.has("authorization")) throw new ApiError("Sign in to use the helper.", 401);
  if (session.authMethod !== "session" || typeof session.accessToken !== "string" || !session.accessToken) {
    throw new ApiError("Sign in to use the helper.", 401);
  }
  return { ...platformActor(user, session), accessToken: session.accessToken };
}

export async function requireHelperSession(request: NextRequest) {
  requirePlatformMcpEnabled();
  const { user, session } = await getAuthFromBearerOrSession(request);
  const { subject, accessToken } = requireHelperBrowserActor(request, user, session);
  if (!(await readPlatformHelperEnabled())) throw new ApiError("The helper is disabled.", 404);
  const userContextHeader = buildUserContextHeader({
    ...user,
    isAuthorized: session.isAuthorized,
    canViewAdmin: session.canViewAdmin,
    canAccessDynamicAgents: (session as { canAccessDynamicAgents?: boolean }).canAccessDynamicAgents,
  });
  return { actor: { subject }, user, session, accessToken, email: user.email, userContextHeader };
}

export function helperReviewPath(value: unknown): value is string {
  return typeof value === "string" && value.length <= 100 && REVIEW_PATH.test(value);
}

export function redactHelperText(text: string, accessToken: string): string {
  return redactPlatformText(text.replaceAll(accessToken, "[redacted]")
    .replace(QUOTED_SECRET, '$1"[redacted]"'));
}

export async function beginHelperHistoryTurn(
  subject: string, conversation_id: string, turn_id: string, message: string, attachments: HelperImageMetadata[] = [],
): Promise<(reply: HelperReply) => Promise<void>> {
  const _id = opaqueSecretDigest(JSON.stringify([subject, conversation_id, turn_id]));
  const now = new Date();
  let turns: Collection<HelperTurn>;
  try {
    turns = await getCollection<HelperTurn>(HELPER_TURNS);
    await recordActiveHelperTurn(subject, conversation_id, now, async () => {
      await turns.insertOne({
        _id, subject, conversation_id, turn_id, message, created_at: now, updated_at: now, lifecycle_managed: true,
        ...(attachments.length > 0 && { attachments }),
      });
    });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    console.error("[platform helper] Could not save the user turn");
    throw new ApiError("Could not save your helper conversation. Try again shortly.", 503);
  }
  return async (reply) => {
    const updated_at = new Date();
    const saved = await turns.updateOne(
      { _id, subject, conversation_id, reply: { $exists: false } },
      { $set: { reply, updated_at } },
    );
    if (saved.matchedCount) await touchHelperConversation(subject, conversation_id, updated_at);
  };
}

export async function resumeHelperHistoryTurn(
  subject: string, conversation_id: string, turn_id: string, changeId: string,
): Promise<(reply: HelperReply) => Promise<void>> {
  await assertActiveHelperConversation(subject, conversation_id);
  const turns = await getCollection<HelperTurn>(HELPER_TURNS);
  const query = {
    subject, conversation_id, turn_id, "reply.pendingReview.changeId": changeId,
  };
  const existing = (await turns.findOne(query, { projection: { reply: 1 } }))?.reply;
  if (!existing) throw new ApiError("This Helper turn is no longer waiting for that review.", 409);
  return async (reply) => {
    const updated_at = new Date();
    const { priorPhases = [], ...previous } = existing;
    const merged: HelperReply = {
      ...reply,
      priorPhases: [...priorPhases, previous],
    };
    const saved = await turns.updateOne(query, { $set: { reply: merged, updated_at } });
    if (!saved.matchedCount) throw new ApiError("This review was already resumed in another tab.", 409);
    await touchHelperConversation(subject, conversation_id, updated_at);
  };
}

function historyTitle(message: string) {
  return message.replace(/\s+/g, " ").trim().slice(0, 60) || "New conversation";
}

function helperHistoryTitle({ title, message, created_at }: { title?: string | null; message: string; created_at: Date }) {
  return {
    title: title || historyTitle(message),
    ...(title == null && created_at.getTime() > Date.now() - TITLE_PENDING_MS && { title_pending: true }),
  };
}

export async function titleFirstHelperTurn(
  { subject, conversation_id, turn_id }: Pick<HelperTurn, "subject" | "conversation_id" | "turn_id">,
  generateTitle: (firstMessage: string) => Promise<string | undefined>,
) {
  const turns = await getCollection<HelperTurn>(HELPER_TURNS);
  const scope = { subject, conversation_id };
  const first = await turns.findOne(scope, {
    sort: { created_at: 1, _id: 1 },
    projection: { _id: 1, turn_id: 1, title: 1, message: 1 },
  });
  if (first?.turn_id !== turn_id || first.title !== undefined) return;
  let title: string | undefined;
  try {
    title = await generateTitle(first.message);
  } finally {
    // A stored empty title marks a completed fallback so history can stop refreshing it.
    await turns.updateOne(
      { ...scope, _id: first._id, turn_id, title: { $exists: false } },
      { $set: { title: title ?? "" } },
    );
  }
}

async function readHelperSummaries(subject: string, rows: HelperConversation[]) {
  if (!rows.length) return [];
  const turns = await getCollection<HelperTurn>(HELPER_TURNS);
  const firstTurns = await turns.aggregate<{ _id: string; title?: string | null; message: string }>([
    { $match: { subject, conversation_id: { $in: rows.map((row) => row.conversation_id) } } },
    { $sort: { conversation_id: 1, created_at: 1, _id: 1 } },
    { $group: {
      _id: "$conversation_id",
      message: { $first: "$message" },
      title: { $first: "$title" },
    } },
  ]).toArray();
  const titles = new Map(firstTurns.map((turn) => [turn._id, turn]));
  return rows.flatMap(({ conversation_id: _id, created_at, updated_at, deleted_at, purging }) => {
    const first = titles.get(_id);
    if (!first && !purging) return [];
    const title = first ? helperHistoryTitle({ ...first, created_at }) : { title: "Helper chat" };
    return [{ _id, created_at, updated_at, deleted_at, ...title }];
  });
}

export async function listHelperHistory(subject: string, page: number) {
  await archiveInactiveHelperConversations(subject);
  const conversations = await helperConversationCollection();
  const rows = await conversations.find({ subject, deleted_at: { $exists: false }, purged: { $ne: true } })
    .sort({ updated_at: -1, conversation_id: -1 }).skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE + 1).toArray();
  return {
    items: await readHelperSummaries(subject, rows.slice(0, PAGE_SIZE)),
    has_more: rows.length > PAGE_SIZE,
  };
}

export async function listHelperTrash(subject: string, cutoff: Date, limit: number) {
  if (await readPlatformHelperEnabled()) {
    await archiveInactiveHelperConversations(subject);
    await purgeExpiredHelperTrash(subject, cutoff);
  }
  const conversations = await helperConversationCollection();
  const query = { subject, deleted_at: { $exists: true as const }, purged: { $ne: true } };
  const [rows, total] = await Promise.all([
    conversations.find(query).sort({ deleted_at: -1, conversation_id: -1 }).limit(limit).toArray(),
    conversations.countDocuments(query),
  ]);
  const items = (await readHelperSummaries(subject, rows)).map((row) => ({
    ...row, kind: HELPER_TRASH_KIND, is_archived: true,
  }));
  return { items, total };
}

function helperPhaseEvents(
  phase: HelperReplyPhase, prefix: string, timestamp: string, resolved: boolean,
): NonNullable<Message["stream_events"]> {
  const legacyIds = (phase.reviewPaths ?? []).filter(helperReviewPath).map(path => path.split("/").at(-1));
  const changeIds = [...new Set([...(phase.changeIds ?? []), ...legacyIds].filter(isPlatformChangeId))];
  const events: NonNullable<Message["stream_events"]> = [];
  const addTool = (id: string, tool_name: string, finished: boolean, result?: string) => {
    events.push({ id: `${id}-start`, timestamp, type: "tool_start", namespace: [],
      toolData: { tool_call_id: id, tool_name } });
    if (finished) events.push({ id: `${id}-end`, timestamp, type: "tool_end", namespace: [],
      toolData: { tool_call_id: id, ...(result && { result }) } });
  };
  let textOffset = 0;
  function addContent(end: number) {
    const content = phase.content.slice(textOffset, end);
    if (content) events.push({
      id: `${prefix}-answer-${textOffset}`, timestamp, type: "content", namespace: [], content,
    });
    textOffset = end;
  }
  for (const tool of phase.tools ?? []) {
    addContent(tool.offset);
    const id = `${prefix}-tool-${tool.call}`;
    events.push("name" in tool
      ? { id: `${id}-start`, timestamp, type: "tool_start", namespace: [],
        toolData: { tool_call_id: id, tool_name: tool.name } }
      : { id: `${id}-end`, timestamp, type: "tool_end", namespace: [],
        toolData: { tool_call_id: id } });
  }
  addContent(phase.content.length);
  for (const [index, changeId] of changeIds.entries()) {
    addTool(`${prefix}-proposal-${index}`, "propose_platform_change", true,
      JSON.stringify({ change_id: changeId, status: "pending" }));
  }
  if (isPlatformHelperTargetId(phase.showTarget)) {
    addTool(`${prefix}-show-me`, "show_me", true, JSON.stringify({ target_id: phase.showTarget }));
  }
  const review = phase.pendingReview;
  if (review && changeIds.includes(review.changeId)) events.push({
    id: `${prefix}-review`, timestamp, type: "input_required", namespace: [],
    metadata: {
      type: resolved ? "platform_change_resumed" : "platform_change_review",
      interrupt_id: review.interruptId, change_id: review.changeId,
    },
  });
  return events;
}

function toChatMessages(turn: HelperTurn): Message[] {
  const base = { conversation_id: turn.conversation_id, metadata: { turn_id: turn.turn_id, is_final: true } };
  const messages: Message[] = [{
    ...base, message_id: `${turn.turn_id}-user`, role: "user", content: turn.message, created_at: turn.created_at,
    ...(turn.attachments?.length && { artifacts: turn.attachments.map(({ name, mime_type, size }) =>
      ({ type: "attachment", name, data: { mime_type, size } })) }),
  }];
  if (turn.reply) {
    const { priorPhases = [], ...latest } = turn.reply;
    const phases = [...priorPhases, latest];
    const timestamp = turn.updated_at.toISOString();
    const events = phases.flatMap((phase, index) =>
      helperPhaseEvents(phase, `${turn.turn_id}-phase-${index}`, timestamp, index < priorPhases.length));
    messages.push({
      ...base, message_id: `${turn.turn_id}-assistant`, role: "assistant",
      content: phases.map(phase => phase.content).filter(Boolean).join("\n\n"),
      ...(latest.pendingReview && { metadata: { ...base.metadata, is_final: false, turn_status: "waiting_for_input" } }),
      created_at: turn.updated_at, stream_events: events,
    });
  }
  return messages;
}

export async function readHelperHistoryTitle(subject: string, conversationId: string) {
  const _id = helperHistoryId(conversationId);
  await assertActiveHelperConversation(subject, _id);
  const first = await (await getCollection<HelperTurn>(HELPER_TURNS)).findOne(
    { subject, conversation_id: _id },
    { sort: { created_at: 1, _id: 1 }, projection: { title: 1, message: 1, created_at: 1 } },
  );
  if (!first) throw new ApiError("Helper conversation not found.", 404);
  return helperHistoryTitle(first);
}

export async function readHelperHistory(subject: string, conversationId: string) {
  const _id = helperHistoryId(conversationId);
  await assertActiveHelperConversation(subject, _id);
  const turns = await (await getCollection<HelperTurn>(HELPER_TURNS))
    .find({ subject, conversation_id: _id }).sort({ created_at: 1, _id: 1 }).toArray();
  if (!turns.length) throw new ApiError("Helper conversation not found.", 404);
  const first = turns[0];
  const updated_at = turns.reduce((latest, turn) => turn.updated_at > latest ? turn.updated_at : latest, first.updated_at);
  return {
    _id,
    ...helperHistoryTitle(first),
    created_at: first.created_at,
    updated_at,
    messages: turns.flatMap(toChatMessages),
  };
}
