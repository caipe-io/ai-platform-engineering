"use client";

import { useEffect, useState } from "react";

import { SimpleLineChart } from "@/components/admin/shared/SimpleLineChart";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { AppUsageSummary } from "@/lib/app-usage";
import { getConfig } from "@/lib/config";
import { ActiveTeamsCard } from "./ActiveTeamsCard";

const utcDateLabel = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

export function AppUsageCards() {
  const appName = getConfig("appName");
  const [usage, setUsage] = useState<AppUsageSummary | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 10_000);
    void (async () => {
      try {
        const response = await fetch("/api/admin/stats/app-usage", { signal: controller.signal });
        if (response.status === 401 || response.status === 403) return;
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const body = await response.json();
        if (!body.success) throw new Error("Could not load app usage");
        if (!controller.signal.aborted && body.data?.enabled) setUsage(body.data);
      } catch (error) {
        if (!controller.signal.aborted) console.error("[Admin] Failed to load app usage:", error);
      } finally {
        window.clearTimeout(timeout);
      }
    })();
    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, []);

  if (!usage) return null;

  const today = new Date();
  const loadsByDate = new Map(usage.daily.map((day) => [day.date, day.loads]));
  const dailyOpens = Array.from({ length: usage.retention_days }, (_, index) => {
    const date = new Date(today);
    date.setUTCDate(today.getUTCDate() - usage.retention_days + index + 1);
    return {
      label: utcDateLabel.format(date),
      value: loadsByDate.get(date.toISOString().slice(0, 10)) ?? 0,
    };
  });

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2" data-testid="stats-app-usage-row">
      <ActiveTeamsCard appName={appName} />
      <Card className="min-w-0">
        <CardHeader>
          <CardTitle>{appName} Opens</CardTitle>
          <CardDescription>Recorded opens and reloads · Last {usage.retention_days} days (UTC)</CardDescription>
        </CardHeader>
        <CardContent>
          {usage.total_loads > 0 ? (
            <>
              <p className="text-2xl font-semibold">{usage.total_loads.toLocaleString()}</p>
              <SimpleLineChart data={dailyOpens} height={230} />
            </>
          ) : (
            <p className="text-sm text-muted-foreground">No opens recorded yet.</p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
