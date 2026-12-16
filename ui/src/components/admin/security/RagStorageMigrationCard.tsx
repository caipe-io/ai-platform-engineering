"use client";

import { useCallback, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { RagStorageMigrationStatus } from "@/types/rag-storage-migration";

const ENDPOINT = "/api/admin/rebac/migrations/rag-storage";
const POLL_INTERVAL_MS = 2_000;

const BLOCKED_MESSAGES: Record<NonNullable<RagStorageMigrationStatus["reason"]>, string> = {
  migration_disabled: "Enable the RAG migration in the deployment.",
  source_unconfigured: "Configure the legacy RAG Redis connection for this deployment.",
  writes_not_paused: "Set global.rag.writesPaused=true and roll out the RAG services before starting.",
  external_snapshot_required: "Resume this import with the original protected snapshot using the migration runbook.",
  snapshot_unavailable: "Restore the original protected snapshot before continuing.",
};

const FAILURE_MESSAGES: Record<NonNullable<RagStorageMigrationStatus["failure_code"]>, string> = {
  interrupted: "The migration was interrupted. Keep writes paused and retry.",
  legacy_source_unavailable: "The legacy Redis connection failed. Check its configuration and availability.",
  legacy_source_empty: "No RAG records were found. Confirm that the connection points to the legacy RAG Redis database.",
  active_legacy_jobs: "Wait for active jobs to finish. Review abandoned jobs in the legacy service and explicitly terminate them before retrying.",
  legacy_clients_connected: "Other clients are connected to legacy Redis. Stop old writers and disconnect any other clients before retrying.",
  source_changed: "Legacy records changed after the drain. Check for writers, drain again and refresh the backup.",
  snapshot_invalid: "The protected snapshot could not be verified. Inspect it using the migration runbook.",
  snapshot_unavailable: "The protected snapshot is unavailable. Restore it before retrying.",
  destination_unavailable: "The destination MongoDB is unavailable. Check its configuration and availability.",
  verification_failed: "The copied data failed verification. Keep writes paused and inspect the mismatch before retrying.",
  migration_failed: "The migration failed. Check the RAG server logs before retrying.",
};

const STAGE_MESSAGES: Record<NonNullable<RagStorageMigrationStatus["stage"]>, string> = {
  drain: "Pausing legacy Redis writes and checking for active jobs and connected writers.",
  snapshot: "Reading legacy Redis records.",
  import: "Copying records into MongoDB.",
  verify: "Verifying the copied data.",
};

const EVENT_LABELS = {
  drain: "Checking legacy writers", drained: "Drain check passed", snapshot: "Opening source snapshot",
  import: "Copying records", verify: "Comparing records", verified: "Verification passed",
  stopping: "Stop requested", stopped: "Stopped safely", failed: "Operation failed",
};

function MigrationProgress({ status }: { status: RagStorageMigrationStatus }) {
  const progress = status.progress;
  const copying = status.stage === "import" || status.stage === "verify";
  return (
    <div className="space-y-2">
      {copying && progress && (
        <div>
          <div className="flex flex-wrap justify-between gap-2 text-sm tabular-nums">
            <span>{progress.completed.toLocaleString()} of {progress.total.toLocaleString()} records processed</span>
            {progress.total > 0 && <span>{Math.floor(100 * progress.completed / progress.total)}%</span>}
          </div>
          <progress className="h-2 w-full accent-primary" aria-label="Records processed" value={progress.completed} max={progress.total || 1} />
          {progress.size > 0 && <p className="text-xs text-muted-foreground">Current list · {progress.entries.toLocaleString()} of {progress.size.toLocaleString()} entries copied</p>}
        </div>
      )}
      {!copying && status.scanned !== undefined && <p>{status.scanned.toLocaleString()} source records read</p>}
      {!!status.activity?.length && (
        <details className="rounded-md border px-3 py-2">
          <summary className="cursor-pointer font-medium">Migration activity</summary>
          <ol className="mt-2 max-h-48 space-y-1 overflow-auto">
            {status.activity.map(({ name, at }, i) => (
              <li key={`${at}-${i}`} className="flex flex-wrap gap-x-3">
                <time className="text-muted-foreground tabular-nums" dateTime={at}>{new Date(at).toLocaleTimeString()}</time>
                {EVENT_LABELS[name]}
              </li>
            ))}
          </ol>
        </details>
      )}
    </div>
  );
}

function isDraining(status?: RagStorageMigrationStatus) {
  const gate = status?.maintenance;
  return !!gate?.paused && gate.writers + gate.commands + gate.claims + gate.jobs > 0;
}

export function RagStorageMigrationCard({ showMaintenance = false }: { showMaintenance?: boolean }) {
  const [status, setStatus] = useState<RagStorageMigrationStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [starting, setStarting] = useState(false);
  const [backupVerified, setBackupVerified] = useState(false);

  const refreshStatus = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await fetch(ENDPOINT, { cache: "no-store", signal });
      if (!response.ok) throw new Error();
      const { data } = await response.json() as { data: RagStorageMigrationStatus };
      if (signal?.aborted) return;
      setStatus(data);
      setError(null);
      return data;
    } catch {
      if (!signal?.aborted) setError("Could not check the RAG migration status.");
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void refreshStatus(controller.signal);
    return () => controller.abort();
  }, [refreshStatus]);

  const running = status?.state === "running";
  const polling = running || isDraining(status ?? undefined);
  useEffect(() => {
    if (!polling) return;
    const controller = new AbortController();
    let timer = window.setTimeout(poll, POLL_INTERVAL_MS);
    async function poll() {
      const next = await refreshStatus(controller.signal);
      if (!controller.signal.aborted && (!next || next.state === "running" || isDraining(next))) {
        timer = window.setTimeout(poll, POLL_INTERVAL_MS);
      }
    }
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [polling, refreshStatus]);

  const gate = showMaintenance && !status?.writes_paused ? status?.maintenance : null;
  if (status?.state === "unconfigured" || (status?.state === "not_needed" && !gate) || (!status && !error)) return null;

  const eligible = status?.state === "ready" || status?.state === "failed" || status?.state === "stopped";
  const canStart = !error && eligible && status.writes_paused;
  const completed = status?.state === "verified" || status?.state === "live";

  async function checkStatus() {
    setChecking(true);
    try {
      await refreshStatus();
    } finally {
      setChecking(false);
    }
  }

  async function submit(action: "pause" | "resume" | "drain" | "migrate" | "stop") {
    if (starting || checking) return;
    if (action === "migrate" && (!canStart || !status?.drained || !backupVerified)) return;
    setStarting(true);
    setError(null);
    setBackupVerified(false);
    try {
      const response = await fetch(ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(action === "migrate" ? { backup_verified: true } : action === "stop" ? { action, run_id: status?.run_id } : { action }),
      });
      if (!response.ok) throw new Error();
      const { data } = await response.json() as { data: RagStorageMigrationStatus };
      setStatus(data);
    } catch {
      const refreshed = await refreshStatus();
      if (refreshed && refreshed.state !== "running") {
        setError("Could not confirm the requested action. Refresh status before retrying.");
      }
    } finally {
      setStarting(false);
    }
  }

  if (gate) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-base">RAG maintenance</CardTitle>
          <CardDescription>Pause new ingestion, cleanup and ontology work across upgraded services. Active work can finish. Queued commands wait for resume.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {error && <p role="alert">{error}</p>}
          {gate.paused && (
            <p role="status">
              {polling ? "Draining" : "Drained"}. Writers {gate.writers}, claimed commands {gate.commands}, datasource leases {gate.claims}, active jobs {gate.jobs}, queued commands {gate.queued}.
            </p>
          )}
          <div className="flex gap-2">
            <Button type="button" onClick={() => submit(gate.paused ? "resume" : "pause")} disabled={!!error || starting || checking}>
              {gate.paused ? "Resume RAG writes" : "Pause and drain RAG"}
            </Button>
            <Button type="button" variant="outline" onClick={checkStatus} disabled={checking || starting}>Refresh status</Button>
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader className="gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1.5">
          <CardTitle className="text-base">RAG storage migration</CardTitle>
          <CardDescription>Copy and verify legacy RAG Redis data in MongoDB.</CardDescription>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={checkStatus} disabled={checking || starting || running}>
          Refresh status
        </Button>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {error && <p role="alert" className="text-destructive">{error}</p>}
        {running && <p role="status">{status.stage ? STAGE_MESSAGES[status.stage] : "Migration is running."}</p>}
        {status && <MigrationProgress status={status} />}
        {running && status.run_id && (
          <Button type="button" variant="outline" disabled={starting || status.stopping} onClick={() => submit("stop")}>
            {status.stopping ? "Stopping safely…" : status.stage === "drain" ? "Stop drain check" : "Stop migration"}
          </Button>
        )}
        {status?.state === "stopped" && <p role="status">
          {status.drained
            ? "Stopped safely. Writes remain paused. Confirm the backup before resuming. A sealed snapshot is reused when available."
            : "Drain check stopped. Writes remain paused. Run the drain check again before migrating."}
        </p>}
        {status?.state === "blocked" && (
          <p role="status">{status.reason ? BLOCKED_MESSAGES[status.reason] : "Check the migration prerequisites before continuing."}</p>
        )}
        {status?.state === "failed" && (
          <p role="alert">{status.failure_code ? FAILURE_MESSAGES[status.failure_code] : FAILURE_MESSAGES.migration_failed}</p>
        )}
        {eligible && !status.writes_paused && <p>{BLOCKED_MESSAGES.writes_not_paused}</p>}
        {canStart && (
          <div className="space-y-3">
            {status.drained ? (
              <p role="status">Drain check passed. Keep legacy writers stopped and verify the external backup.</p>
            ) : (
              <>
                <p>Stop legacy producers before continuing. Older services cannot be stopped remotely. This check briefly pauses writes on dedicated legacy Redis and refuses connected clients or running jobs.</p>
                {status.active_jobs !== undefined && <p>Active legacy jobs {status.active_jobs}</p>}
                <Button type="button" onClick={() => submit("drain")} disabled={starting || checking}>Drain legacy RAG</Button>
              </>
            )}
            <label className="flex items-start gap-2">
              <input type="checkbox" checked={backupVerified} onChange={(event) => setBackupVerified(event.target.checked)} disabled={!status.drained || starting} />
              I saved a readable external backup of legacy Redis.
            </label>
            <Button type="button" onClick={() => submit("migrate")} disabled={!status.drained || !backupVerified || starting || checking}>
              {starting ? "Starting migration…" : status.state === "failed" ? "Retry migration" : status.state === "stopped" && status.drained ? "Resume migration" : "Start migration"}
            </Button>
          </div>
        )}
        {completed && (
          <div className="space-y-3">
            <p role="status" className="font-medium">
              {status.state === "live" ? "RAG is using the migrated MongoDB data." : "The MongoDB migration is verified."}
              {status.verified_records !== undefined && ` ${status.verified_records.toLocaleString()} records verified.`}
            </p>
            {status.verified_at && (
              <p className="text-muted-foreground">
                Verified on <time dateTime={status.verified_at}>{new Date(status.verified_at).toLocaleString()}</time>
              </p>
            )}
            {status.writes_paused && (
              <p>Set <code>global.rag.writesPaused=false</code> and restart the RAG server, ingestors, and ontology agent.</p>
            )}
            <h3 className="font-medium">Retire legacy RAG Redis after validation</h3>
            <ol className="list-decimal space-y-2 pl-5">
              <li>Validate datasources, ingestion jobs, previews, reloads, and ontology against MongoDB.</li>
              <li>Keep the verified external Redis backup. Check <code>helm get manifest</code> for <code>helm.sh/resource-policy: keep</code> on the legacy Redis PVC in the installed release.</li>
              <li>In a later Helm upgrade, set <code>rag-stack.rag-redis.enabled=false</code> for the platform chart or <code>rag-redis.enabled=false</code> for the standalone RAG chart. Keep the PVC through the rollback window.</li>
            </ol>
            <p>The platform cache is configured separately under <code>caipe-redis</code>.</p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
