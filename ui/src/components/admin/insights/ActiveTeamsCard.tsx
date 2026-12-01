"use client";

import { useEffect, useState } from "react";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { SimpleLineChart } from "@/components/admin/shared/SimpleLineChart";
import type { ActiveTeamUsage } from "@/lib/active-team-usage";
import { getConfig } from "@/lib/config";

export function ActiveTeamsCard() {
  const appName = getConfig("appName");
  const [data, setData] = useState<ActiveTeamUsage | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch("/api/admin/stats/active-teams?days=30", { signal: controller.signal });
        if (response.status === 401 || response.status === 403) return;
        const body = await response.json();
        if (!response.ok || !body.success) throw new Error("Active team statistics are unavailable.");
        if (!controller.signal.aborted && body.data?.enabled === true) setData(body.data);
      } catch (error) {
        if (!controller.signal.aborted) console.error("[Admin] Failed to load active team statistics:", error);
      }
    })();
    return () => controller.abort();
  }, []);

  if (!data) return null;

  const maximum = data.by_team.reduce((max, team) => Math.max(max, team.active_users), 1);
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2" data-testid="stats-card-active-teams">
      <Card className="min-w-0">
        <CardHeader>
          <CardTitle>Active Teams</CardTitle>
          <CardDescription>Daily team activity in {appName} · Last {data.retention_days} days (UTC)</CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          <SimpleLineChart
            data={data.daily.map((row) => ({
              label: new Date(`${row.date}T00:00:00.000Z`).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" }),
              value: row.active_teams,
            }))}
            height={230}
            color="rgb(16, 185, 129)"
          />
          <div>
            <h3 className="mb-3 text-sm font-medium">Active users by team</h3>
            {data.by_team.length > 0 ? (
              <div className="space-y-3">
                {data.by_team.map((team) => (
                  <div key={team.team_label} className="grid grid-cols-[minmax(0,1fr)_2fr_auto] items-center gap-3 text-sm">
                    <span className="truncate" title={team.team_label}>{team.team_label}</span>
                    <span className="h-2 overflow-hidden rounded bg-muted" aria-hidden="true">
                      <span className="block h-full rounded bg-emerald-500" style={{ width: `${(team.active_users / maximum) * 100}%` }} />
                    </span>
                    <span className="text-right text-muted-foreground">{team.active_users} users · {team.active_days} days</span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">No team activity in this period.</p>
            )}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
