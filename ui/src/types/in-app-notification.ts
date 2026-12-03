import type { NotificationFollowResource } from "@/lib/notifications/resource-follows";

export type InAppNotificationSeverity =
  | "info"
  | "success"
  | "warning"
  | "error";

export type InAppNotificationCategory = "general" | "platform_health";
export type InAppNotificationLifecycleStatus = "active" | "resolved";
export type InAppNotificationResolutionType = "automatic_audit" | "human";

export interface InAppNotificationDocument {
  _id: string;
  event_key: string;
  recipient_user_subjects: string[];
  recipient_team_slugs: string[];
  recipient_organization_admins: boolean;
  recipient_platform_users?: boolean;
  title: string;
  message: string;
  href?: string;
  /** Recipient-bound launch marker; the destination remains in href. */
  callback_marker?: string;
  severity: InAppNotificationSeverity;
  category?: InAppNotificationCategory;
  source_label?: string;
  source_id?: string;
  correlation_key?: string;
  resource_follow?: NotificationFollowResource;
  /** Catalog event type, such as "service.degraded". Lets per-event preferences filter shared entries. */
  event_type?: string;
  lifecycle_status?: InAppNotificationLifecycleStatus;
  resolved_at?: string;
  resolved_by_subject?: string;
  resolution_type?: InAppNotificationResolutionType;
  resolution_note?: string;
  created_at: string;
  updated_at: string;
  read_by_subjects: string[];
  archived_at?: string;
  /** When MongoDB may delete this entry. Only event notifications set it. */
  expires_at?: Date;
}

export interface InAppNotificationView {
  id: string;
  title: string;
  message: string;
  href?: string;
  severity: InAppNotificationSeverity;
  category: InAppNotificationCategory;
  source_label?: string;
  source_id?: string;
  event_type?: string;
  lifecycle_status?: InAppNotificationLifecycleStatus;
  resolved_at?: string;
  created_at: string;
  read: boolean;
}

export interface InAppNotificationPage {
  notifications: InAppNotificationView[];
  unread_count: number;
  pagination: {
    page: number;
    page_size: number;
    total: number;
    total_pages: number;
  };
}
