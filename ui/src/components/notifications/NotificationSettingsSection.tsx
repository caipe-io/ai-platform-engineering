"use client";

import { useId, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export function NotificationSettingsSection({
  title,
  description,
  collapsibleLabel,
  expanded = true,
  onExpandedChange,
  children,
}: {
  title: ReactNode;
  description?: string;
  collapsibleLabel?: string;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="border-b border-border/60 pb-3">
      <div className="flex min-h-9 items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 id={id} className="text-sm font-semibold">{title}</h2>
          {description && <p className="text-xs text-muted-foreground">{description}</p>}
        </div>
        {collapsibleLabel && onExpandedChange && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-8 w-8 shrink-0"
            aria-label={`${expanded ? "Collapse" : "Expand"} ${collapsibleLabel}`}
            aria-expanded={expanded}
            aria-controls={`${id}-body`}
            onClick={() => onExpandedChange(!expanded)}
          >
            <ChevronDown aria-hidden="true" className={cn("h-4 w-4 transition-transform", expanded && "rotate-180")} />
          </Button>
        )}
      </div>
      <div id={`${id}-body`} hidden={!expanded} className="pt-2">
        {expanded && children}
      </div>
    </section>
  );
}
