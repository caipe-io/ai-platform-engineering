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
  active_legacy_jobs: "Legacy ingestion jobs are still active. Drain or explicitly terminate them before retrying.",
  snapshot_invalid: "The protected snapshot could not be verified. Inspect it using the migration runbook.",
  snapshot_unavailable: "The protected snapshot is unavailable. Restore it before retrying.",
  destination_unavailable: "The destination MongoDB is unavailable. Check its configuration and availability.",
  verification_failed: "The copied data failed verification. Keep writes paused and inspect the mismatch before retrying.",
  migration_failed: "The migration failed. Check the RAG server logs before retrying.",
};

const STAGE_MESSAGES: Record<NonNullable<RagStorageMigrationStatus["stage"]>, string> = {
  snapshot: "Reading legacy Redis records.",
  import: "Copying records into MongoDB.",
  verify: "Verifying the copied data.",
};

export function RagStorageMigrationCard() {
  const [status, setStatus] = useState<RagStorageMigrationStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [starting, setStarting] = useState(false);
  const [writersStopped, setWritersStopped] = useState(false);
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
  useEffect(() => {
    if (!running) return;
    const controller = new AbortController();
    let timer = window.setTimeout(poll, POLL_INTERVAL_MS);
    async function poll() {
      const next = await refreshStatus(controller.signal);
      if (!controller.signal.aborted && (!next || next.state === "running")) {
        timer = window.setTimeout(poll, POLL_INTERVAL_MS);
      }
    }
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [running, refreshStatus]);

  if (status?.state === "unconfigured" || status?.state === "not_needed" || (!status && !error)) return null;

  const eligible = status?.state === "ready" || status?.state === "failed";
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

  async function startMigration() {
    if (!canStart || !writersStopped || !backupVerified || starting || checking) return;
    setStarting(true);
    setError(null);
    setWritersStopped(false);
    setBackupVerified(false);
    try {
      const response = await fetch(ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ legacy_writers_stopped: writersStopped, backup_verified: backupVerified }),
      });
      if (!response.ok) throw new Error();
      const { data } = await response.json() as { data: RagStorageMigrationStatus };
      setStatus(data);
    } catch {
      const refreshed = await refreshStatus();
      if (refreshed && !["running", "verified", "live"].includes(refreshed.state)) {
        setError("The migration did not start. Check its status and prerequisites before retrying.");
      }
    } finally {
      setStarting(false);
    }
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
        {status?.state === "blocked" && (
          <p role="status">{status.reason ? BLOCKED_MESSAGES[status.reason] : "Check the migration prerequisites before continuing."}</p>
        )}
        {status?.state === "failed" && (
          <p role="alert">{status.failure_code ? FAILURE_MESSAGES[status.failure_code] : FAILURE_MESSAGES.migration_failed}</p>
        )}
        {eligible && !status.writes_paused && <p>{BLOCKED_MESSAGES.writes_not_paused}</p>}
        {canStart && (
          <div className="space-y-3">
            <label className="flex items-start gap-2">
              <input type="checkbox" checked={writersStopped} onChange={(event) => setWritersStopped(event.target.checked)} disabled={starting} />
              I stopped all legacy RAG writers and drained their jobs.
            </label>
            <label className="flex items-start gap-2">
              <input type="checkbox" checked={backupVerified} onChange={(event) => setBackupVerified(event.target.checked)} disabled={starting} />
              I saved a readable external backup of legacy Redis.
            </label>
            <Button type="button" onClick={startMigration} disabled={!writersStopped || !backupVerified || starting || checking}>
              {starting ? "Starting migration…" : status.state === "failed" ? "Retry migration" : "Start migration"}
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
