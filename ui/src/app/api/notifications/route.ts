import { notificationCallbackUri } from "@/lib/notifications/callback";
import { consumeNotificationQuota } from "@/lib/notifications/limits.server";
import { readNotificationJson } from "@/lib/notifications/http.server";
import { NextRequest, after } from "next/server";

import {
  ApiError,
  getAuthFromBearerOrSession,
  successResponse,
  withErrorHandler,
} from "@/lib/api-middleware";
import { getRequestOrigin } from "@/app/api/skills/_lib/request-origin";
import { enqueueNotification } from "@/lib/notifications/delivery.server";
import { deliveryAllowed, getNotificationSource } from "@/lib/notifications/subscriptions.server";
import { resolveRecipients } from "@/lib/notifications/audience.server";
import { findNotificationProducer } from "@/lib/agentic-apps/notification-producer";
import { createInAppNotification, listInAppNotifications } from "@/lib/in-app-notifications.server";
import { inboxAccessOptions } from "@/lib/notification-preferences.server";
import { runPlatformHealthNotificationAudit } from "@/lib/platform-health-notifications.server";

function positiveInteger(value: string | null, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export const GET = withErrorHandler(async (request: NextRequest) => {
  const { user, session } = await getAuthFromBearerOrSession(request);
  const subject = typeof session.sub === "string" ? session.sub.trim() : "";
  if (!subject) throw new ApiError("Your session has expired. Please sign in again.", 401);
  const params = request.nextUrl.searchParams;
  const viewOptions = await inboxAccessOptions(subject, session, user);
  const page = await listInAppNotifications(subject, {
    page: positiveInteger(params.get("page"), 1),
    pageSize: positiveInteger(params.get("page_size"), 10),
    ...viewOptions,
  });
  after(() => runPlatformHealthNotificationAudit(getRequestOrigin(request)));
  return successResponse(page);
});

const MAX_RECIPIENTS = 50;
const LIMITS = { eventKey: 200, title: 200, message: 1000, href: 500 } as const;
const SEVERITIES = ["info", "success", "warning", "error"] as const;
type Severity = (typeof SEVERITIES)[number];

function text(value: unknown, field: keyof typeof LIMITS): string {
  if (typeof value !== "string" || !value.trim() || value.length > LIMITS[field]) {
    throw new ApiError(`${field} is required and at most ${LIMITS[field]} characters`, 400, "BAD_REQUEST");
  }
  return value.trim();
}

/**
 * An installed app creates a notification for named users about its own work.
 * Only the service account an installed app is bound to may call it, and only
 * for users, never a team, the organization's admins or every user. The event
 * key and source label come from the app's identity, so one app cannot
 * overwrite or pose as another.
 */
export const POST = withErrorHandler(async (request: NextRequest) => {
  const { session } = await getAuthFromBearerOrSession(request);
  const caller = session as { isServiceAccount?: boolean; serviceAccountClientId?: string };
  const app = caller.isServiceAccount === true ? findNotificationProducer(caller.serviceAccountClientId) : null;
  if (!app) throw new ApiError("This credential may not create notifications", 403, "FORBIDDEN");

  const body = await readNotificationJson(request);
  if (!body || typeof body !== "object") throw new ApiError("Request body must be JSON", 400, "BAD_REQUEST");

  const recipients = body.recipientUserSubjects;
  if (
    !Array.isArray(recipients) ||
    recipients.length === 0 ||
    recipients.length > MAX_RECIPIENTS ||
    !recipients.every((sub) => typeof sub === "string" && sub.trim())
  ) {
    throw new ApiError(`recipientUserSubjects needs 1 to ${MAX_RECIPIENTS} subjects`, 400, "BAD_REQUEST");
  }
  let href: string | undefined;
  try { href = notificationCallbackUri(body.callbackUri, body.href); }
  catch { throw new ApiError("callbackUri/href must be matching relative application paths", 400, "BAD_REQUEST"); }
  const severity = body.severity ?? "info";
  if (!SEVERITIES.includes(severity as Severity)) {
    throw new ApiError("severity is not recognised", 400, "BAD_REQUEST");
  }

  const eventKey = text(body.eventKey, "eventKey");
  const title = text(body.title, "title"), message = text(body.message, "message");
  const sourceId = `app:${app.manifest.id}`;
  const source = await getNotificationSource(`app:${app.manifest.id}`);
  const eventType = typeof body.eventType === "string" ? body.eventType : undefined;
  if (source && (!eventType || !source.events.some(event => event.id === eventType))) {
    throw new ApiError("Select a registered notification eventType", 400);
  }
  const appManagedInbox = source && app.installation.bindings?.appManagedNotificationInbox === true;
  if (source && eventType && !appManagedInbox) {
    const audience = await resolveRecipients(
      recipients.map((subject: string) => ({ subject: subject.trim() })),
      { includeOrgAdmins: false },
    );
    await consumeNotificationQuota(sourceId, 200, Math.max(1, audience.recipients.length));
    for (const recipient of audience.recipients) await consumeNotificationQuota(`recipient:${recipient.subject}`, 20);
    for (const recipient of audience.recipients) await enqueueNotification({
      id: eventKey, sourceId: `app:${app.manifest.id}`, sourceLabel: app.manifest.displayName,
      eventType, recipient, title, message, href, severity: severity as Severity, retentionDays: 90,
    });
    return successResponse({ queued: audience.recipients.length, skipped: audience.skipped + audience.rejected }, 202);
  }
  await consumeNotificationQuota(sourceId, 200, recipients.length);
  let inboxRecipients = recipients as string[];
  if (appManagedInbox && eventType) {
    const audience = await resolveRecipients(
      inboxRecipients.map(subject => ({ subject: subject.trim() })),
      { includeOrgAdmins: false },
    );
    const allowed = await Promise.all(audience.recipients.map(async ({ subject }) =>
      await deliveryAllowed(subject, sourceId, eventType, "in_app") ? subject : null,
    ));
    inboxRecipients = allowed.filter((subject): subject is string => subject !== null);
    if (!inboxRecipients.length) return successResponse({ created: false });
  }
  const created = await createInAppNotification({
    eventKey: `app:${app.installation.appId}:${eventKey}`,
    recipientUserSubjects: inboxRecipients,
    ...(appManagedInbox && eventType ? { eventType } : {}),
    title,
    message,
    href,
    severity: severity as Severity,
    sourceLabel: app.manifest.displayName,
    sourceId: `app:${app.installation.appId}`,
  });
  return successResponse({ created }, created ? 201 : 200);
});
