import { resolveRecipients } from "@/lib/notifications/audience.server";
import {
  publishNotificationEvent,
  type NotificationPublishOutcome,
} from "@/lib/notifications/consumer.server";
import { MAX_REQUEST_RECIPIENTS, type NotificationEventRequest } from "@/lib/notifications/request";
import { ingestionSourceName, listResourceFollowerSubjects } from "./resource-follows.server";

export interface FanOutResult {
  /** Resolved recipients the event was offered to. */
  recipients: number;
  /** Recipients dropped because no user record matched them. */
  skipped: number;
  /** Recipients rejected because the supplied subject and email named different users. */
  rejected: number;
  results: Record<NotificationPublishOutcome, number>;
}

/**
 * Expands one request into one event per recipient and publishes each through
 * the normal path, so every recipient's own preferences apply. Never throws.
 * Per-recipient event keys differ, so redelivering the whole request cannot
 * create duplicates.
 */
export async function publishNotificationRequest(
  request: NotificationEventRequest,
): Promise<FanOutResult> {
  const results: Record<NotificationPublishOutcome, number> = {
    delivered: 0,
    queued: 0,
    disabled: 0,
    invalid: 0,
    failed: 0,
  };

  const totals: FanOutResult = { recipients: 0, skipped: 0, rejected: 0, results };
  try {
    const recipients = request.resourceFollow?.type === "ingestion_source"
      ? (await listResourceFollowerSubjects(
          request.resourceFollow,
          new Date(String(request.base.occurred_at)),
        )).map((subject) => ({ subject }))
      : request.recipients;
    if (!recipients.length && !request.includeOrgAdmins) return totals;

    let base = request.base;
    if (request.resourceFollow?.type === "ingestion_source") {
      const name = await ingestionSourceName(request.resourceFollow.id);
      const data = request.base.data as Record<string, unknown>;
      if (name) base = { ...base, data: { ...data, summary: `${name} · ${data.title}`.slice(0, 500) } };
    }

    // Include an empty batch for the existing organization-admin audience.
    for (let start = 0; start < Math.max(recipients.length, 1); start += MAX_REQUEST_RECIPIENTS) {
      const audience = await resolveRecipients(recipients.slice(start, start + MAX_REQUEST_RECIPIENTS), {
        includeOrgAdmins: request.includeOrgAdmins && start === 0,
      });
      totals.recipients += audience.recipients.length;
      totals.skipped += audience.skipped;
      totals.rejected += audience.rejected;
      const outcomes = await Promise.all(
        audience.recipients.map((recipient) =>
          publishNotificationEvent({
            ...base,
            recipient_subject: recipient.subject,
            recipient_email: recipient.email,
          }),
        ),
      );
      for (const outcome of outcomes) results[outcome] += 1;
    }
  } catch (error) {
    console.error("[notifications] could not resolve recipients", error);
    results.failed += 1;
  }
  return totals;
}
