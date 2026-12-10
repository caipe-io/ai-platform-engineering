"use client";

import { CheckCircle, ChevronDown, Clock3, Loader2, Square, XCircle } from "lucide-react";
import { useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";

const states = {
  queued: { Icon: Clock3, label: "queued", text: "text-muted-foreground", background: "bg-muted/30 border-border/50" },
  running: { Icon: Loader2, label: "running", text: "text-amber-500", background: "bg-amber-500/10 border-amber-500/25" },
  completed: { Icon: CheckCircle, label: "done", text: "text-emerald-600 dark:text-emerald-400", background: "bg-emerald-500/8 border-emerald-500/20" },
  failed: { Icon: XCircle, label: "failed", text: "text-red-500", background: "bg-red-500/10 border-red-500/25" },
  cancelled: { Icon: Square, label: "stopped", text: "text-muted-foreground", background: "bg-muted/30 border-border/50" },
};

export type TimelineActivityStatus = keyof typeof states;

export function TimelineActivityItem({
  name, status, description, notice, children, autoExpand = false, isNested = false,
}: {
  name: string;
  status: TimelineActivityStatus;
  description?: string;
  notice?: ReactNode;
  children?: ReactNode;
  autoExpand?: boolean;
  isNested?: boolean;
}) {
  const [userExpanded, setUserExpanded] = useState<boolean>();
  const expanded = userExpanded ?? autoExpand;
  const { Icon, label, text, background } = states[status];
  const header = (
    <>
      <Icon aria-hidden="true" className={cn("shrink-0", text, isNested ? "size-2.5" : "size-3", status === "running" && "motion-safe:animate-spin")} />
      <span className="shrink-0 font-medium text-foreground/80">{name}</span>
      {description && <span className={cn("min-w-0 flex-1 truncate text-muted-foreground", isNested ? "text-[9px]" : "text-[10px]")}>
        {description}
      </span>}
      <span className={cn("ml-auto shrink-0", text, isNested ? "text-[8px]" : "text-[10px]")}>{label}</span>
      {children && <ChevronDown aria-hidden="true" className={cn(
        "shrink-0 text-muted-foreground motion-safe:transition-transform",
        expanded && "rotate-180",
        isNested ? "size-2.5" : "size-3"
      )} />}
    </>
  );

  return (
    <div className={cn("min-w-0 rounded-md border", background, isNested ? "px-2 py-1 text-[10px]" : "px-2 py-1.5 text-xs")}>
      {children ? (
        <details open={expanded}>
          <summary
            className="flex cursor-pointer list-none items-center gap-2 rounded-sm hover:bg-foreground/5 focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden"
            onClick={event => {
              event.preventDefault();
              setUserExpanded(!expanded);
            }}
          >
            {header}
          </summary>
          <div className="mt-1.5">{children}</div>
        </details>
      ) : (
        <div className="flex items-center gap-2">{header}</div>
      )}
      {notice}
    </div>
  );
}
