import { getCollection } from "@/lib/mongodb";
import { resolveRecipients } from "@/lib/notifications/audience.server";
import { NOTIFICATION_ENVELOPE_VERSION } from "@/lib/notifications/envelope";
import { publishNotificationRequest } from "@/lib/notifications/fanout.server";
import { isUnsafeRbacBypassEnabled } from "@/lib/rbac/bypass";
import { agentSuggestionsHref } from "@/types/agent-suggestion";
import type { DynamicAgentConfig } from "@/types/dynamic-agent";

const CLAIM_MS = 60_000;
const MAX_RETRY_MS = 60 * 60_000;

interface SuggestionNotification {
  _id: string;
  agentId: string;
  ownerSubject: string;
  status: "pending" | "proposed" | "applied" | "dismissed";
  changeId?: string;
  expiresAt: Date;
  notificationAvailableAt?: Date;
  notificationAttempts?: number;
  notifiedAt?: Date;
}

const suggestionNotifications = () => getCollection<SuggestionNotification>("agent_suggestions");

export async function isAgentSuggestionNotificationCurrent(suggestionId: string, ownerSubject: string): Promise<boolean> {
  if (isUnsafeRbacBypassEnabled()) return false;
  const suggestion = await (await suggestionNotifications()).findOne({
    _id: suggestionId, ownerSubject, status: "pending", changeId: { $exists: false }, expiresAt: { $gt: new Date() },
  }, { projection: { agentId: 1, expiresAt: 1 } });
  if (!suggestion) return false;
  const agent = await (await getCollection<DynamicAgentConfig>("dynamic_agents")).findOne({
    _id: suggestion.agentId, owner_subject: ownerSubject, config_driven: { $ne: true },
  }, { projection: { _id: 1 } });
  return Boolean(agent) && suggestion.expiresAt.getTime() > Date.now();
}

export async function requireAgentSuggestionRecipient(ownerSubject: string): Promise<void> {
  const { recipients, skipped, rejected } = await resolveRecipients([{ subject: ownerSubject }], { includeOrgAdmins: false });
  if (recipients.length !== 1 || skipped || rejected) {
    throw new Error("Could not resolve the suggestion owner");
  }
}

export async function notifyAgentSuggestion({
  ownerSubject,
  agentId,
  suggestionId,
}: {
  ownerSubject: string;
  agentId: string;
  suggestionId: string;
}): Promise<"queued" | "disabled"> {
  const { results, skipped, rejected } = await publishNotificationRequest({
    recipients: [{ subject: ownerSubject }],
    includeOrgAdmins: false,
    base: {
      id: suggestionId,
      version: NOTIFICATION_ENVELOPE_VERSION,
      type: "agent.suggestion_ready",
      occurred_at: new Date().toISOString(),
      resource: { type: "agent_suggestion", id: suggestionId },
      attempt_id: suggestionId,
      data: {
        status: "pending",
        title: "Agent prompt suggestion ready",
        summary: "Review a prompt suggestion for an agent you own.",
        callbackUri: agentSuggestionsHref(agentId, suggestionId),
      },
    },
  });
  if (results.failed || results.invalid || skipped || rejected) {
    throw new Error("Could not queue the suggestion notification");
  }
  if (results.queued || results.delivered) return "queued";
  if (results.disabled) return "disabled";
  throw new Error("Could not queue the suggestion notification");
}

/** Suggestions carry the durable intent until the notification queue accepts it or the owner opts out. */
export async function queueDueAgentSuggestionNotifications(): Promise<void> {
  const suggestions = await suggestionNotifications();
  const now = new Date();
  const due = {
    status: "pending" as const, changeId: { $exists: false },
    expiresAt: { $gt: now }, notificationAvailableAt: { $lte: now },
  };
  const candidates = await suggestions.find(due, { projection: { _id: 1 } })
    .sort({ notificationAvailableAt: 1 }).limit(25).toArray();
  for (const candidate of candidates) {
    const leaseUntil = new Date(Date.now() + CLAIM_MS);
    const claimed = await suggestions.findOneAndUpdate({ ...due, _id: candidate._id }, {
      $set: { notificationAvailableAt: leaseUntil },
      $inc: { notificationAttempts: 1 },
    }, { returnDocument: "after", projection: { agentId: 1, ownerSubject: 1, notificationAttempts: 1 } });
    if (!claimed) continue;
    const claim = { _id: claimed._id, notificationAvailableAt: leaseUntil };
    try {
      const current = await isAgentSuggestionNotificationCurrent(claimed._id, claimed.ownerSubject);
      const queued = current && await notifyAgentSuggestion({
        agentId: claimed.agentId, ownerSubject: claimed.ownerSubject, suggestionId: claimed._id,
      }) === "queued";
      await suggestions.updateOne(claim, {
        ...(queued && { $set: { notifiedAt: new Date() } }),
        $unset: { notificationAvailableAt: "", notificationAttempts: "" },
      });
    } catch (error) {
      console.warn("[notification-delivery] suggestion notification deferred", error instanceof Error ? error.name : "unknown");
      const retryDelay = Math.min(MAX_RETRY_MS, 5000 * 2 ** (claimed.notificationAttempts ?? 1));
      await suggestions.updateOne(claim, {
        $set: { notificationAvailableAt: new Date(Date.now() + retryDelay) },
      });
    }
  }
}
