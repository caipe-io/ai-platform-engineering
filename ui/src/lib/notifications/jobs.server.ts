import { getCollection } from "@/lib/mongodb";
import type { NotificationDispatch } from "./delivery-types";
import { notificationKey } from "./subscriptions.server";

export interface NotificationJob extends NotificationDispatch {
  _id: string;
  expanded: boolean;
  createdAt: Date;
  expiresAt: Date;
}

/** Persist acceptance before returning; expansion can resume after a process exits. */
export async function enqueueNotification(input: NotificationDispatch): Promise<void> {
  if (process.env.NOTIFICATION_EVENTS_ENABLED === "false")
    throw new Error("Notifications are disabled");
  await (await getCollection<NotificationJob>("notification_jobs")).updateOne(
    { _id: notificationKey(input.sourceId, input.id, input.recipient.subject) },
    {
      $setOnInsert: {
        ...input,
        expanded: false,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 90 * 86400_000),
      },
    },
    { upsert: true },
  );
}
