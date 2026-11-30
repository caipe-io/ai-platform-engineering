"use client";

import { useEffect, useState } from "react";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { SimpleLineChart } from "@/components/admin/shared/SimpleLineChart";
import type { ActiveTeamUsage } from "@/lib/active-team-usage";
import { AsyncStatsCard } from "./AsyncStatsCard";

export function ActiveTeamsCard() {
  const [data, setData] = useState<ActiveTeamUsage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch("/api/admin/stats/active-teams?days=30", { signal: controller.signal });
        const body = await response.json();
        if (!response.ok || !body.success) throw new Error("Active team statistics are unavailable.");
        if (!controller.signal.aborted) setData(body.data as ActiveTeamUsage);
      } catch {
        if (!controller.signal.aborted) setError("Active team statistics are unavailable.");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, []);

  return (
    <AsyncStatsCard loading={loading} error={error} testId="stats-card-active-teams">
      <Card>
        <CardHeader>
          <CardTitle>Active Teams</CardTitle>
          {data?.enabled && (
            <CardDescription>Daily team activity in GRID · Last {data.retention_days} days (UTC)</CardDescription>
          )}
        </CardHeader>
        <CardContent className="space-y-6">
          {data?.enabled === false ? (
            <p className="text-sm text-muted-foreground">Active team tracking is off.</p>
          ) : data?.enabled === true ? (
            <>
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
                {data.by_team.length ? (
                  <div className="space-y-3">
                    {data.by_team.map((team) => {
                      const maximum = Math.max(...data.by_team.map((item) => item.active_users), 1);
                      return (
                        <div key={team.team_label} className="grid grid-cols-[minmax(7rem,1fr)_3fr_auto] items-center gap-3 text-sm">
                          <span className="truncate" title={team.team_label}>{team.team_label}</span>
                          <span className="h-2 overflow-hidden rounded bg-muted" aria-hidden="true">
                            <span className="block h-full rounded bg-emerald-500" style={{ width: `${(team.active_users / maximum) * 100}%` }} />
                          </span>
                          <span className="text-right text-muted-foreground">{team.active_users} users · {team.active_days} days</span>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">No team activity in this period.</p>
                )}
              </div>
            </>
          ) : (
            <p className="text-sm text-muted-foreground">Active team statistics are unavailable.</p>
          )}
        </CardContent>
      </Card>
    </AsyncStatsCard>
  );
}
