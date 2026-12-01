"use client";

import Link from "next/link";

import { ResourceFollowButton, useResourceFollows } from "@/components/notifications/ResourceFollowButton";
import { getConfig } from "@/lib/config";
import { NOTIFICATION_FOLLOW_RESOURCES, type NotificationFollowType } from "@/lib/notifications/resource-follows";

const GROUPS = ["workflow", "autonomous_agent", "ingestion_source", "conversation"] as const;

function FollowingGroup({ type, browse }: { type: NotificationFollowType; browse: boolean }) {
  const follows = useResourceFollows(type, true);
  const { href, label } = NOTIFICATION_FOLLOW_RESOURCES[type];
  const resources = follows.resources.filter(({ id }) => follows.ids?.has(id));

  return (
    <section aria-label={label}>
      <div className="flex items-center justify-between gap-3 border-b border-border/50 pb-1">
        <h3 className="text-sm font-medium">{label}</h3>
        {browse && <Link href={href} className="text-xs text-primary hover:underline">Browse {label.toLowerCase()}</Link>}
      </div>
      {follows.failedToLoad ? (
        <p role="alert" className="py-2 text-sm text-destructive">Could not load follows.</p>
      ) : !follows.ids ? (
        <p role="status" className="py-2 text-sm text-muted-foreground">Loading…</p>
      ) : resources.length === 0 ? (
        <p className="py-2 text-sm text-muted-foreground">None followed</p>
      ) : (
        <ul className="divide-y divide-border/50">
          {resources.map(({ id, name }) => {
            const encoded = encodeURIComponent(id);
            const resourceHref = type === "workflow" ? `/workflows?workflow=${encoded}`
              : type === "conversation" ? `/chat/${encoded}` : null;
            return (
              <li key={id} className="flex min-h-11 items-center justify-between gap-3">
                {resourceHref ? <Link href={resourceHref} className="min-w-0 break-words text-sm hover:underline">{name}</Link>
                  : <span className="min-w-0 break-words text-sm">{name}</span>}
                <ResourceFollowButton follows={follows} id={id} name={name} />
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function NotificationFollowingSettings() {
  return (
    <div className="space-y-4">
      {GROUPS.map((type) => (
        <FollowingGroup key={type} type={type} browse={
          (type !== "ingestion_source" || getConfig("ragEnabled")) &&
          (type !== "autonomous_agent" || getConfig("autonomousAgentsEnabled"))
        } />
      ))}
    </div>
  );
}
