"use client";

import { useEffect, useState } from "react";
import { Bell, BellRing } from "lucide-react";

import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import type { NotificationFollowType } from "@/lib/notifications/resource-follows";

const ENDPOINT = "/api/notifications/follows";

export function useResourceFollows(type: NotificationFollowType) {
  const { toast } = useToast();
  const [ids, setIds] = useState<Set<string> | null>(null);
  const [pending, setPending] = useState(new Set<string>());
  const [failedToLoad, setFailedToLoad] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(`${ENDPOINT}?type=${type}`, { signal: controller.signal });
        const result = await response.json();
        if (!response.ok || !result.success || !Array.isArray(result.data?.ids)) {
          throw new Error("Could not load followed resources");
        }
        if (!controller.signal.aborted) setIds(new Set(result.data.ids));
      } catch {
        if (!controller.signal.aborted) setFailedToLoad(true);
      }
    })();
    return () => controller.abort();
  }, [type]);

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

  return { ids, pending, failedToLoad, change };
}

export function ResourceFollowButton({
  follows, id, name, compact = false, notifyLabel = false,
}: {
  follows: ReturnType<typeof useResourceFollows>;
  id: string;
  name: string;
  compact?: boolean;
  notifyLabel?: boolean;
}) {
  const following = follows.ids?.has(id) ?? false;
  const label = notifyLabel ? `Notify me about ${name}` : following ? `Unfollow ${name}` : `Follow ${name}`;
  const Icon = following ? BellRing : Bell;
  return (
    <Button
      type="button"
      variant="ghost"
      size={compact ? "icon" : "sm"}
      className={compact ? "h-7 w-7 shrink-0" : "shrink-0 gap-1.5"}
      aria-label={label}
      aria-pressed={following}
      title={follows.failedToLoad ? "Could not load followed resources" : label}
      disabled={!follows.ids || follows.pending.has(id)}
      onClick={(event) => {
        event.stopPropagation();
        void follows.change(id, !following);
      }}
    >
      <Icon aria-hidden="true" className="h-4 w-4" />
      {!compact && (notifyLabel ? "Notify me" : following ? "Following" : "Follow")}
    </Button>
  );
}
