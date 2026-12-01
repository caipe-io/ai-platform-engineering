import { notificationCallbackPath } from "@/lib/notifications/callback";
import { NOTIFICATION_FOLLOW_RESOURCES, type NotificationFollowResource } from "@/lib/notifications/resource-follows";
import { randomUUID } from "node:crypto";

import { forwardAdminNotificationToSlack } from "@/lib/admin-notification-forwarding.server";
import { getCollection } from "@/lib/mongodb";
import { checkOpenFgaTuple, listOpenFgaObjects } from "@/lib/rbac/openfga";
import { organizationObjectId } from "@/lib/rbac/organization";
import type {
  InAppNotificationDocument,
  InAppNotificationPage,
  InAppNotificationCategory,
  InAppNotificationLifecycleStatus,
  InAppNotificationResolutionType,
  InAppNotificationSeverity,
} from "@/types/in-app-notification";

const NOTIFICATION_COLLECTION = "in_app_notifications";

type InboxVisibilityOptions = {
  includePlatformNotifications?: boolean;
  allowedAppSourceIds?: string[];
  excludedEventTypes?: string[];
  visibleResources?: NotificationFollowResource[];
};

const LEGACY_APP_EVENT_KEY = /^app:/;
const LEGACY_PLATFORM_HEALTH_KEYS = {
  "service.degraded": /^platform-health:.*:opened$/,
  "service.recovered": /^platform-health:.*:opened:resolved$/,
} as const;

function legacyAppKeyPrefix(sourceId: string): RegExp {
  return new RegExp(`^${sourceId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:`);
}

function normalizedStrings(values: string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean))).sort();
}

function teamSlugFromObject(value: string): string | null {
  const match = /^team:(.+)$/.exec(value);
  return match?.[1]?.trim() || null;
}

async function notificationAudienceQuery(
  subject: string,
  options: InboxVisibilityOptions = {},
): Promise<Record<string, unknown>> {
  let teamSlugs: string[] = [];
  let organizationAdmin = false;
  const [teamResult, adminResult] = await Promise.allSettled([
    listOpenFgaObjects({
      user: `user:${subject}`,
      relation: "member",
      type: "team",
    }),
    checkOpenFgaTuple({
      user: `user:${subject}`,
      relation: "can_manage",
      object: organizationObjectId(),
    }),
  ]);
  if (teamResult.status === "fulfilled") {
    const result = teamResult.value;
    teamSlugs = result.objects
      .map(teamSlugFromObject)
      .filter((value): value is string => Boolean(value));
  } else {
    console.error(
      "[notifications] could not resolve team memberships",
      teamResult.reason,
    );
  }
  if (adminResult.status === "fulfilled") {
    organizationAdmin = adminResult.value.allowed;
  } else {
    console.error(
      "[notifications] could not resolve organization access",
      adminResult.reason,
    );
  }
  const visibility: Record<string, unknown>[] = [];
  const withoutSource = { $exists: false };
  if (options.allowedAppSourceIds) {
    visibility.push({
      $or: [
        { source_id: "platform" },
        { source_id: { $in: options.allowedAppSourceIds } },
        { source_id: withoutSource, event_key: { $not: LEGACY_APP_EVENT_KEY } },
        ...(options.allowedAppSourceIds.length ? [{
          source_id: withoutSource,
          event_key: { $in: options.allowedAppSourceIds.map(legacyAppKeyPrefix) },
        }] : []),
      ],
    });
  }
  if (options.excludedEventTypes?.length) {
    const eventType = { $in: options.excludedEventTypes };
    const legacyHealthKeys = Object.entries(LEGACY_PLATFORM_HEALTH_KEYS)
      .filter(([type]) => options.excludedEventTypes?.includes(type))
      .map(([, key]) => key);
    visibility.push({
      $nor: [
        { source_id: "platform", event_type: eventType },
        { source_id: withoutSource, event_key: { $not: LEGACY_APP_EVENT_KEY }, event_type: eventType },
        ...(legacyHealthKeys.length > 0
          ? [{
              category: "platform_health",
              event_type: { $exists: false },
              event_key: { $in: legacyHealthKeys },
            }]
          : []),
      ],
    });
  }
  const visibleResources = options.visibleResources;
  if (visibleResources) {
    visibility.push({
      $or: [
        { resource_follow: { $exists: false } },
        ...Object.keys(NOTIFICATION_FOLLOW_RESOURCES).map((type) => ({
          "resource_follow.type": type,
          "resource_follow.id": { $in: visibleResources.filter((resource) => resource.type === type).map((resource) => resource.id) },
        })),
      ],
    });
  }
  return {
    archived_at: { $exists: false },
    ...(visibility.length ? { $and: visibility } : {}),
    ...(options.includePlatformNotifications === false
      ? { category: { $ne: "platform_health" } }
      : {}),
    $or: [
      { recipient_user_subjects: subject },
      ...(teamSlugs.length > 0
        ? [{ recipient_team_slugs: { $in: teamSlugs } }]
        : []),
      ...(organizationAdmin ? [{ recipient_organization_admins: true }] : []),
      { recipient_platform_users: true },
    ],
  };
}

export async function createInAppNotification(input: {
  eventKey: string;
  recipientUserSubjects?: string[];
  recipientTeamSlugs?: string[];
  recipientOrganizationAdmins?: boolean;
  recipientPlatformUsers?: boolean;
  title: string;
  message: string;
  href?: string;
  callbackMarker?: string;
  severity?: InAppNotificationSeverity;
  category?: InAppNotificationCategory;
  sourceLabel?: string;
  sourceId?: string;
  correlationKey?: string;
  eventType?: string;
  resourceFollow?: NotificationFollowResource;
  /** Keep the entry this many days, then let MongoDB delete it. Omit to keep it. */
  retentionDays?: number;
  lifecycleStatus?: InAppNotificationLifecycleStatus;
}): Promise<boolean> {
  const recipientUserSubjects = normalizedStrings(input.recipientUserSubjects ?? []);
  const recipientTeamSlugs = normalizedStrings(input.recipientTeamSlugs ?? []);
  const recipientOrganizationAdmins = input.recipientOrganizationAdmins === true;
  const recipientPlatformUsers = input.recipientPlatformUsers === true;
  if (
    recipientUserSubjects.length === 0 &&
    recipientTeamSlugs.length === 0 &&
    !recipientOrganizationAdmins &&
    !recipientPlatformUsers
  ) return false;

  const collection = await getCollection<InAppNotificationDocument>(
    NOTIFICATION_COLLECTION,
  );
  const now = new Date().toISOString();
  const severity = input.severity ?? "info";
  const result = await collection.updateOne(
    { event_key: input.eventKey } as never,
    {
      $setOnInsert: {
        _id: randomUUID(),
        event_key: input.eventKey,
        recipient_user_subjects: recipientUserSubjects,
        recipient_team_slugs: recipientTeamSlugs,
        recipient_organization_admins: recipientOrganizationAdmins,
        recipient_platform_users: recipientPlatformUsers,
        title: input.title,
        message: input.message,
        ...(input.href ? { href: input.href } : {}),
        ...(input.callbackMarker ? { callback_marker: input.callbackMarker } : {}),
        severity,
        category: input.category ?? "general",
        ...(input.sourceLabel ? { source_label: input.sourceLabel } : {}),
        ...(input.sourceId ? { source_id: input.sourceId } : {}),
        ...(input.correlationKey ? { correlation_key: input.correlationKey } : {}),
        ...(input.eventType ? { event_type: input.eventType } : {}),
        ...(input.resourceFollow ? { resource_follow: input.resourceFollow } : {}),
        ...(input.retentionDays && input.retentionDays > 0
          ? { expires_at: new Date(Date.now() + input.retentionDays * 24 * 60 * 60 * 1000) }
          : {}),
        ...(input.lifecycleStatus ? { lifecycle_status: input.lifecycleStatus } : {}),
        created_at: now,
        updated_at: now,
        read_by_subjects: [],
      },
    } as never,
    { upsert: true },
  );

  // Only forward genuinely new notifications — `$setOnInsert` means a
  // duplicate `event_key` upsert leaves `upsertedCount` at 0, so a retried
  // or re-triggered call never posts a second Slack message for the same
  // event. Fire-and-forget: a Slack outage must never slow down or break
  // in-app notification creation.
  if (result.upsertedCount > 0 && recipientOrganizationAdmins) {
    void forwardAdminNotificationToSlack({
      title: input.title,
      message: input.message,
      href: input.href,
      severity,
      sourceLabel: input.sourceLabel,
    }).catch(() => {});
  }
  return result.upsertedCount > 0;
}

export async function resolveInAppNotification(input: {
  eventKey: string;
  resolvedAt: string;
  resolvedBySubject?: string;
  resolutionType: InAppNotificationResolutionType;
  resolutionNote?: string;
}): Promise<boolean> {
  const collection = await getCollection<InAppNotificationDocument>(
    NOTIFICATION_COLLECTION,
  );
  const result = await collection.updateOne(
    { event_key: input.eventKey, archived_at: { $exists: false } } as never,
    {
      $set: {
        lifecycle_status: "resolved",
        resolved_at: input.resolvedAt,
        resolution_type: input.resolutionType,
        ...(input.resolvedBySubject
          ? { resolved_by_subject: input.resolvedBySubject }
          : {}),
        ...(input.resolutionNote ? { resolution_note: input.resolutionNote } : {}),
        updated_at: input.resolvedAt,
      },
    } as never,
  );
  return result.matchedCount > 0;
}

export async function archiveInAppNotifications(
  eventKeys: string[],
): Promise<void> {
  const keys = normalizedStrings(eventKeys);
  if (keys.length === 0) return;
  const collection = await getCollection<InAppNotificationDocument>(
    NOTIFICATION_COLLECTION,
  );
  const now = new Date().toISOString();
  await collection.updateMany(
    { event_key: { $in: keys }, archived_at: { $exists: false } } as never,
    { $set: { archived_at: now, updated_at: now } } as never,
  );
}

export async function listInAppNotifications(
  subject: string,
  options: InboxVisibilityOptions & { page?: number; pageSize?: number } = {},
): Promise<InAppNotificationPage> {
  const collection = await getCollection<InAppNotificationDocument>(
    NOTIFICATION_COLLECTION,
  );
  const audience = await notificationAudienceQuery(subject, options);
  const requestedPage = Math.max(1, Math.floor(options.page ?? 1));
  const pageSize = Math.min(50, Math.max(1, Math.floor(options.pageSize ?? 10)));
  const [total, unreadCount] = await Promise.all([
    collection.countDocuments(audience as never),
    collection.countDocuments({
      $and: [audience, { read_by_subjects: { $ne: subject } }],
    } as never),
  ]);
  const totalPages = total === 0 ? 1 : Math.ceil(total / pageSize);
  const page = Math.min(requestedPage, totalPages);
  const rows = await collection
    .find(audience as never)
    .sort({ created_at: -1, _id: -1 })
    .skip((page - 1) * pageSize)
    .limit(pageSize)
    .toArray();

  return {
    notifications: rows.map((row) => ({
      id: row._id,
      title: row.title,
      message: row.message,
      ...(row.callback_marker ? { href: notificationCallbackPath(row.callback_marker) } : row.href ? { href: row.href } : {}),
      severity: row.severity,
      category: row.category ?? "general",
      ...(row.source_label ? { source_label: row.source_label } : {}),
      ...(row.source_id ? { source_id: row.source_id } : {}),
      ...(row.event_type ? { event_type: row.event_type } : {}),
      ...(row.lifecycle_status
        ? { lifecycle_status: row.lifecycle_status }
        : {}),
      ...(row.resolved_at ? { resolved_at: row.resolved_at } : {}),
      created_at: row.created_at,
      read: row.read_by_subjects.includes(subject),
    })),
    unread_count: unreadCount,
    pagination: {
      page,
      page_size: pageSize,
      total,
      total_pages: totalPages,
    },
  };
}

export async function markInAppNotificationRead(
  subject: string,
  id: string,
  options: InboxVisibilityOptions = {},
): Promise<boolean> {
  const collection = await getCollection<InAppNotificationDocument>(
    NOTIFICATION_COLLECTION,
  );
  const audience = await notificationAudienceQuery(subject, options);
  const result = await collection.updateOne(
    { $and: [{ _id: id }, audience] } as never,
    {
      $addToSet: { read_by_subjects: subject },
      $set: { updated_at: new Date().toISOString() },
    } as never,
  );
  return result.matchedCount > 0;
}

export async function markAllInAppNotificationsRead(
  subject: string,
  options: InboxVisibilityOptions = {},
): Promise<number> {
  const collection = await getCollection<InAppNotificationDocument>(
    NOTIFICATION_COLLECTION,
  );
  const audience = await notificationAudienceQuery(subject, options);
  const result = await collection.updateMany(
    { $and: [audience, { read_by_subjects: { $ne: subject } }] } as never,
    {
      $addToSet: { read_by_subjects: subject },
      $set: { updated_at: new Date().toISOString() },
    } as never,
  );
  return result.modifiedCount;
}
