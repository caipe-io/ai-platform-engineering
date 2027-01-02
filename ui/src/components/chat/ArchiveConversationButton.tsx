"use client";

import { Archive } from "lucide-react";
import type { MouseEventHandler } from "react";

import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

export function ArchiveConversationButton({ onClick, disabled, className }: {
  onClick: MouseEventHandler<HTMLButtonElement>;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button type="button" variant="ghost" size="icon" className={cn("h-6 w-6", className)}
            aria-label="Archive conversation" disabled={disabled} onClick={onClick}>
            <Archive className="h-3 w-3" aria-hidden />
          </Button>
        </TooltipTrigger>
        <TooltipContent className="pointer-events-none">Archive conversation</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
