import type { ComponentPropsWithoutRef } from "react";

import { cn } from "@/lib/utils";
import type { DiffLine } from "./diff-lines";

export function LineDiff({ lines, ...props }: ComponentPropsWithoutRef<"div"> & { lines: DiffLine[] }) {
  return (
    <div {...props} className={cn("max-h-64 overflow-y-auto px-3 pb-2 font-mono text-xs", props.className)}>
      {lines.map((line, index) => (
        <div key={index} className={cn(
          "whitespace-pre-wrap break-words",
          line.op === "add" && "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
          line.op === "remove" && "bg-rose-500/10 text-rose-700 dark:text-rose-300 line-through",
        )}>
          <span aria-hidden className="mr-1 select-none text-muted-foreground">
            {line.op === "add" ? "+" : line.op === "remove" ? "−" : " "}
          </span>
          {line.op !== "equal" && <span className="sr-only">{line.op === "add" ? "Added " : "Removed "}</span>}
          {line.text || " "}
        </div>
      ))}
    </div>
  );
}
