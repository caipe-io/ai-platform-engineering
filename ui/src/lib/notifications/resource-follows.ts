import type { NotificationEventType } from "./taxonomy";

export const NOTIFICATION_FOLLOW_RESOURCES = {
  workflow: {
    href: "/workflows",
    label: "Workflows",
    events: ["workflow.started", "workflow.completed", "workflow.failed", "workflow.requires_input"],
  },
  conversation: {
    href: "/chat",
    label: "Chats",
    events: ["agent.completed", "agent.failed", "agent.requires_input"],
  },
  ingestion_source: {
    href: "/knowledge-bases/ingestion-sources",
    label: "Ingestion sources",
    events: ["ingestion.completed", "ingestion.failed"],
  },
  autonomous_agent: {
    href: "/autonomous",
    label: "Autonomous agents",
    events: ["agent.completed", "agent.failed"],
  },
} satisfies Record<string, { href: string; label: string; events: NotificationEventType[] }>;

export type NotificationFollowType = keyof typeof NOTIFICATION_FOLLOW_RESOURCES;
export interface NotificationFollowResource {
  type: NotificationFollowType;
  id: string;
}

export interface FollowedNotificationResource {
  id: string;
  name: string;
}

export function isNotificationFollowType(value: unknown): value is NotificationFollowType {
  return typeof value === "string" && Object.hasOwn(NOTIFICATION_FOLLOW_RESOURCES, value);
}

export function supportsFollowEvent(type: NotificationFollowType, event: NotificationEventType): boolean {
  const events: readonly NotificationEventType[] = NOTIFICATION_FOLLOW_RESOURCES[type].events;
  return events.includes(event);
}
