import { getCollection } from "@/lib/mongodb";
import { PLATFORM_CONFIG_ID } from "@/lib/platform-default-agent";
import {
  NOTIFICATION_EVENT_CATALOG,
  NOTIFICATION_EVENT_TYPES,
  type NotificationEventType,
} from "./taxonomy";

export interface NotificationDefaultsDocument {
  notification_defaults?: Record<string, Record<string, boolean>>;
}

/** Store the group and event as separate MongoDB fields so edits can update one event atomically. */
export function resolveNotificationDefaults(
  stored: NotificationDefaultsDocument["notification_defaults"],
): Record<NotificationEventType, boolean> {
  return Object.fromEntries(
    NOTIFICATION_EVENT_TYPES.map((type) => {
      const [group, event] = type.split(".");
      const value = stored?.[group]?.[event];
      return [type, typeof value === "boolean" ? value : NOTIFICATION_EVENT_CATALOG[type].defaultEnabled];
    }),
  ) as Record<NotificationEventType, boolean>;
}

export async function loadNotificationDefaults(): Promise<Record<NotificationEventType, boolean>> {
  const collection = await getCollection<NotificationDefaultsDocument & { _id: string }>("platform_config");
  const doc = await collection.findOne(
    { _id: PLATFORM_CONFIG_ID },
    { projection: { notification_defaults: 1 } },
  );
  return resolveNotificationDefaults(doc?.notification_defaults);
}
