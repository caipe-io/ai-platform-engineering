import type { IngestionJob } from "./Models";

// Matches the minimum enforced by the RAG ingestor scheduler.
const MIN_RELOAD_INTERVAL_SECONDS = 60;

export function formatReloadInterval(seconds: number): string {
  const units = [[86_400, "d"], [3_600, "h"], [60, "min"]] as const;
  const unit = units.find(([size]) => seconds % size === 0);
  return unit ? `${seconds / unit[0]} ${unit[1]}` : `${seconds} s`;
}

function RunTime({ seconds }: { seconds: number }) {
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return "Unavailable";
  return <time dateTime={date.toISOString()}>{date.toLocaleString()}</time>;
}

export function DatasourceReloadStatus({
  reloadInterval,
  enabled = true,
  configDriven = false,
  deploymentManaged = false,
  lastUpdated,
  jobs,
  loadingJobs,
}: {
  reloadInterval: number | undefined;
  enabled?: boolean;
  configDriven?: boolean;
  deploymentManaged?: boolean;
  lastUpdated: number | null | undefined;
  jobs: IngestionJob[] | undefined;
  loadingJobs: boolean;
}) {
  const interval = reloadInterval == null
    ? undefined
    : deploymentManaged ? reloadInterval : Math.max(reloadInterval, MIN_RELOAD_INTERVAL_SECONDS);
  const nextEligibleAt = lastUpdated == null || interval == null ? null : lastUpdated + interval;
  const lastSuccess = jobs?.reduce<number | null>((latest, job) => {
    if (job.status !== "completed" || job.completed_at == null) return latest;
    return latest == null ? job.completed_at : Math.max(latest, job.completed_at);
  }, null);

  return (
    <dl className="mt-2 flex flex-wrap gap-x-6 gap-y-1 text-xs">
      <div>
        <dt className="text-muted-foreground">Reload interval</dt>
        <dd>{enabled ? (interval == null ? "Not reported" : `Every ${formatReloadInterval(interval)}`) : "Manual only"}</dd>
        {configDriven && <dd className="text-muted-foreground">App config · Read only</dd>}
        {deploymentManaged && <dd className="text-muted-foreground">Deployment managed · Read only</dd>}
      </div>
      <div>
        <dt className="text-muted-foreground">Next eligible run</dt>
        <dd>
          {deploymentManaged
            ? "Managed by ingestor"
            : enabled ? (nextEligibleAt == null ? "Eligible now" : <RunTime seconds={nextEligibleAt} />) : "—"}
        </dd>
      </div>
      <div>
        <dt className="text-muted-foreground">Last successful run</dt>
        <dd>
          {lastSuccess != null
            ? <RunTime seconds={lastSuccess} />
            : loadingJobs ? "Loading…" : jobs ? "None recorded" : "Unavailable"}
        </dd>
      </div>
    </dl>
  );
}
