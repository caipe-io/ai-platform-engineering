"use client";

import { useEffect, useState } from "react";
import { BellOff, BellRing } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useToast } from "@/components/ui/toast";
import type { FollowedNotificationResource, NotificationFollowType } from "@/lib/notifications/resource-follows";

const ENDPOINT = "/api/notifications/follows";

export function useResourceFollows(type: NotificationFollowType, details = false) {
  const { toast } = useToast();
  const [ids, setIds] = useState<Set<string> | null>(null);
  const [resources, setResources] = useState<FollowedNotificationResource[]>([]);
  const [pending, setPending] = useState(new Set<string>());
  const [failedToLoad, setFailedToLoad] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(`${ENDPOINT}?type=${type}${details ? "&details=true" : ""}`, { signal: controller.signal });
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error("Could not load followed resources");
        if (controller.signal.aborted) return;
        if (details && Array.isArray(result.data?.resources)) {
          const items = result.data.resources as FollowedNotificationResource[];
          setResources(items);
          setIds(new Set(items.map(({ id }) => id)));
        } else if (!details && Array.isArray(result.data?.ids)) {
          setIds(new Set(result.data.ids));
        } else {
          throw new Error("Could not load followed resources");
        }
      } catch {
        if (!controller.signal.aborted) setFailedToLoad(true);
      }
    })();
    return () => controller.abort();
  }, [details, type]);

  async function change(id: string, enabled: boolean) {
    setPending((current) => new Set(current).add(id));
    try {
      const response = await fetch(ENDPOINT, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type, id, enabled }),
      });
      const result = await response.json();
      if (!response.ok || !result.success) {
        throw new Error(result.error || "Could not update follow");
      }
      setIds((current) => {
        const next = new Set(current);
        if (enabled) next.add(id);
        else next.delete(id);
        return next;
      });
    } catch (reason) {
      toast(reason instanceof Error ? reason.message : "Could not update follow", "error");
    } finally {
      setPending((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    }
  }

  return { ids, resources, pending, failedToLoad, change };
}

export function ResourceFollowButton({
  follows, id, name,
}: {
  follows: Pick<ReturnType<typeof useResourceFollows>, "ids" | "pending" | "failedToLoad" | "change">;
  id: string;
  name: string;
}) {
  const following = follows.ids?.has(id) ?? false;
  const Icon = following ? BellRing : BellOff;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={cn(
            "h-8 w-8 shrink-0 text-muted-foreground",
            following && "bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary",
          )}
          aria-label={`Notifications for ${name}`}
          aria-pressed={following}
          title={follows.failedToLoad ? "Could not load followed resources" : undefined}
          disabled={!follows.ids || follows.pending.has(id)}
          onClick={(event) => {
            event.stopPropagation();
            void follows.change(id, !following);
          }}
        >
          <Icon aria-hidden="true" className="h-4 w-4" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{following ? "Turn off notifications" : "Notify me"}</TooltipContent>
    </Tooltip>
  );
}
