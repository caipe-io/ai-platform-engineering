"use client";

import { SearchablePicker } from "@/components/ui/searchable-picker";

const SOURCE_LABELS = {
  all: "All Sources",
  web: "Web",
  slack: "Slack",
  webex: "Webex",
  api: "API",
};

export type InsightsSource = keyof typeof SOURCE_LABELS;

interface InsightsSourcePickerProps {
  value: InsightsSource;
  onChange: (source: InsightsSource) => void;
  options: readonly InsightsSource[];
}

export function InsightsSourcePicker({ value, onChange, options }: InsightsSourcePickerProps) {
  return (
    <div className="w-32 shrink-0">
      <SearchablePicker
        options={options}
        selected={value}
        onSelect={onChange}
        getOptionKey={(source) => source}
        getOptionLabel={(source) => SOURCE_LABELS[source]}
        ariaLabel="Source"
        placeholder="All Sources"
        searchPlaceholder="Search sources"
        emptyLabel="No sources found"
        triggerClassName="h-8 px-2 py-0 pr-8 text-xs"
        contentClassName="w-40 [&_input]:min-w-0"
      />
    </div>
  );
}
