import { cn } from "@/lib/utils";

interface ProgressProps {
  label: string;
  value?: number;
  max?: number;
  className?: string;
}

/** Omitting value signals ongoing work with an unknown total. */
export function Progress({ label, value, max = 1, className }: ProgressProps) {
  return (
    <progress
      className={cn("h-2 w-full accent-primary", className)}
      aria-label={label}
      value={value}
      max={max > 0 ? max : 1}
    />
  );
}
