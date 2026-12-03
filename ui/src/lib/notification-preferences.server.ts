import { channelEnabled } from "@/lib/notifications/channels";
import { allowedNotificationAppSourceIds, readSourceSubscriptions } from "@/lib/notifications/subscriptions.server";
import { NOTIFICATION_EVENT_TYPES } from "@/lib/notifications/taxonomy";
import { getCollection } from "@/lib/mongodb";
import { loadNotificationDefaults } from "@/lib/notifications/defaults.server";
import type { NotificationFollowResource } from "@/lib/notifications/resource-follows";
import { visibleNotificationResources } from "@/lib/notifications/resource-follows.server";
import {
  isNotificationEnabled,
  type NotificationPreferences,
} from "@/lib/notifications/preferences";
import type { NotificationEventType } from "@/lib/notifications/taxonomy";
import type { UserSettings } from "@/types/mongodb";

/**
 * Events stored once for a whole audience, such as every org admin, rather
 * than once per person. They cannot be skipped when written, so each viewer's
 * preferences filter them when the inbox is read.
 */
export const SHARED_INBOX_EVENT_TYPES: NotificationEventType[] = [
  "service.degraded",
  "service.recovered",
];

export async function platformHealthNotificationsEnabled(
  userEmail: string,
): Promise<boolean> {
  const normalizedEmail = userEmail.trim();
  if (!normalizedEmail) return true;

  const settings = await getCollection<UserSettings>("user_settings");
  const userSettings = await settings.findOne({ user_id: normalizedEmail });
  return userSettings?.notifications?.platform_health !== false;
}

export interface InboxViewOptions {
  includePlatformNotifications: boolean;
  excludedEventTypes: string[];
}

/** What this user has chosen to hide from their inbox, in one settings read. */
export async function inboxViewOptions(userEmail: string, subject?: string): Promise<InboxViewOptions> {
  const normalizedEmail = userEmail.trim();
  if (!normalizedEmail) return { includePlatformNotifications: true, excludedEventTypes: [] };

  const settings = await getCollection<UserSettings>("user_settings");
  const [userSettings, defaults] = await Promise.all([
    settings.findOne(
      { user_id: normalizedEmail },
      { projection: { "notifications.platform_health": 1, notification_preferences: 1 } },
    ),
    loadNotificationDefaults(),
  ]);
  const preferences: NotificationPreferences | null = userSettings?.notification_preferences ?? null;
  const excluded = SHARED_INBOX_EVENT_TYPES.filter(
    (type) => !isNotificationEnabled(type, preferences, defaults),
  );
  if (subject) {
    const { global, source, events } = await readSourceSubscriptions(subject, "platform", NOTIFICATION_EVENT_TYPES);
    for (const type of NOTIFICATION_EVENT_TYPES) {
      const event = events.get(type) ?? null;
      if (!channelEnabled("in_app", global, source, event)) excluded.push(type);
    }
  }
  return {
    includePlatformNotifications: userSettings?.notifications?.platform_health !== false,
    excludedEventTypes: [...new Set(excluded)],
  };
}

/** Resolve the same preferences and app visibility for inbox reads and updates. */
export async function inboxAccessOptions(
  subject: string,
  session: Record<string, unknown>,
  user: { email: string; role?: string },
): Promise<InboxViewOptions & { allowedAppSourceIds: string[]; visibleResources: NotificationFollowResource[] }> {
  const [preferences, allowedAppSourceIds, visibleResources] = await Promise.all([
    inboxViewOptions(user.email, subject),
    allowedNotificationAppSourceIds(subject, session, user.role),
    visibleNotificationResources(subject),
  ]);
  return { ...preferences, allowedAppSourceIds, visibleResources };
}
