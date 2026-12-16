"use client";

import { useEffect, useState } from "react";

import { CollapsibleSection } from "@/components/shared/timeline/CollapsibleSection";
import { useRagAdminStatus } from "@/hooks/useRagAdminStatus";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { RagStorageMigrationStatus } from "@/types/rag-storage-migration";

const ENDPOINT = "/api/admin/rebac/migrations/rag-storage";
const isRunning = (status: RagStorageMigrationStatus) => status.state === "running";

const BLOCKED_MESSAGES: Record<NonNullable<RagStorageMigrationStatus["reason"]>, string> = {
  upgrade_required: "Keep writes paused. Deploy matching RAG server and UI versions with drain and resume support, then refresh status.",
  migration_disabled: "Enable the RAG migration in the deployment.",
  source_unconfigured: "Configure the legacy RAG Redis connection for this deployment.",
  writes_not_paused: "Set global.rag.writesPaused=true and roll out the RAG services before starting.",
  external_snapshot_required: "Resume this import with the original protected snapshot using the migration runbook.",
  snapshot_unavailable: "Restore the original protected snapshot before continuing.",
};

const FAILURE_MESSAGES: Record<NonNullable<RagStorageMigrationStatus["failure_code"]>, string> = {
  interrupted: "The migration was interrupted. Keep writes paused and retry.",
  legacy_source_unavailable: "The legacy Redis connection failed. Check its configuration and availability.",
  legacy_unpause_failed: "Could not confirm that Redis released its write pause. Check the dedicated legacy server before retrying.",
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
  const copying = status.stage === "import";
  return (
    <div className="space-y-2">
      {copying && progress && (
        <div>
          <div className="flex flex-wrap justify-between gap-2 text-sm tabular-nums">
            <span>{progress.completed.toLocaleString()} of {progress.total.toLocaleString()} records processed</span>
            {progress.total > 0 && <span>{Math.floor(100 * progress.completed / progress.total)}%</span>}
          </div>
          <Progress label="Records processed" value={progress.completed} max={progress.total} />
          {progress.size > 0 && <p className="text-xs text-muted-foreground">Current list · {progress.entries.toLocaleString()} of {progress.size.toLocaleString()} entries copied</p>}
        </div>
      )}
      {status.stage === "verify" && status.state === "running" && <Progress label="Verifying MongoDB records" />}
      {!copying && status.scanned !== undefined && (
        <p>{status.scanned.toLocaleString()} {status.stage === "verify" ? "MongoDB documents scanned" : "source records read"}</p>
      )}
      {!!status.activity?.length && (
        <CollapsibleSection title="Migration activity" defaultExpanded={false}>
          <ol className="mt-2 max-h-48 space-y-1 overflow-auto">
            {status.activity.map(({ name, at }, i) => (
              <li key={`${at}-${i}`} className="flex flex-wrap gap-x-3">
                <time className="text-muted-foreground tabular-nums" dateTime={at}>{new Date(at).toLocaleTimeString()}</time>
                {EVENT_LABELS[name]}
              </li>
            ))}
          </ol>
        </CollapsibleSection>
      )}
    </div>
  );
}

const STOP_ERROR = "Could not confirm the stop request. Check the current run before retrying.";

function stopConfirmed(status?: RagStorageMigrationStatus, runId?: string) {
  return !!runId && status?.run_id === runId && (status.stopping || status.state === "stopped");
}

export function RagStorageMigrationCard({ onStateChange }: {
  onStateChange?: (state: RagStorageMigrationStatus["state"]) => void;
} = {}) {
  const { status, error, setError, checking, starting, checkStatus, post } = useRagAdminStatus(
    ENDPOINT, isRunning, "Could not check the RAG migration status.",
  );
  const state = status?.state;
  useEffect(() => {
    if (state) onStateChange?.(state);
  }, [state, onStateChange]);
  const [stopError, setStopError] = useState<string | null>(null);
  const [confirmedDrain, setConfirmedDrain] = useState<string>();
  const backupVerified = !!confirmedDrain && confirmedDrain === status?.drain_id;
  const running = status?.state === "running";
  if (status?.state === "unconfigured" || status?.state === "not_needed" || (!status && !error)) return null;

  const eligible = status?.state === "ready" || status?.state === "failed" || status?.state === "stopped";
  const canStart = !error && eligible && status.writes_paused;
  const completed = status?.state === "verified" || status?.state === "live";

  async function submit(action: "drain" | "migrate" | "stop") {
    if (starting || checking) return;
    if (action === "migrate" && (!canStart || !status?.drained || !backupVerified)) return;
    setStopError(null);
    setConfirmedDrain(undefined);
    const { accepted, data } = await post(action === "migrate" ? { backup_verified: true, drain_id: confirmedDrain }
      : action === "stop" ? { action, run_id: status?.run_id } : { action });
    if (action === "stop") {
      if (!stopConfirmed(data, status?.run_id)) setStopError(STOP_ERROR);
    } else if (!accepted && data) {
      const succeeded = action === "drain" ? data.state === "ready" && data.drained
        : data.state === "verified" || data.state === "live";
      const inFlight = isRunning(data) && (action === "drain" ? data.stage === "drain" : data.stage !== "drain");
      if (!succeeded && !inFlight) setError("Could not confirm the requested action. Refresh status before retrying.");
    }
  }

  return (
    <Card>
      <CardHeader className="gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="text-base">RAG storage migration</CardTitle>
            <Badge variant="outline">Manual</Badge>
            {state && <Badge variant="secondary">{completed ? "completed" : state}</Badge>}
          </div>
          <CardDescription>Copy and verify legacy RAG Redis data in MongoDB.</CardDescription>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={checkStatus} disabled={checking || starting || running}>
          Refresh status
        </Button>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {error && <p role="alert" className="text-destructive">{error}</p>}
        {stopError && <p role="alert" className="text-destructive">{stopError}</p>}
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
            <Label className="flex items-start gap-2 leading-5">
              <Input className="mt-0.5 size-4 shrink-0 p-0 accent-primary" type="checkbox" checked={backupVerified} onChange={(event) => setConfirmedDrain(event.target.checked ? status.drain_id : undefined)} disabled={!status.drained || !status.drain_id || starting} />
              I saved a readable external backup of legacy Redis.
            </Label>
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
