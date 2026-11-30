"use client";

import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { autonomousApi } from "./api";
import type { AutonomousTask, DelayedRun } from "./types";

export function TaskScheduleDetails({ task, onChange }: { task: AutonomousTask; onChange: () => void }) {
  const [runs, setRuns] = useState<DelayedRun[]>([]);
  const [scheduledChats, setScheduledChats] = useState<Array<{ id: string; title: string; created_at: string }>>([]);
  const [runAt, setRunAt] = useState("");
  const [reason, setReason] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setRuns((await autonomousApi.listDelayedRuns(task.id)).items);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load one-off runs.");
    }
  }, [task.id]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!task.migration) return;
    void autonomousApi.listScheduledChats(task.id).then(setScheduledChats).catch((err) => {
      setError(err instanceof Error ? err.message : "Could not load previous scheduled chats.");
    });
  }, [task.id, task.migration]);
  useEffect(() => {
    if (!runs.some((run) => run.status === "pending" || run.status === "claimed")) return;
    const timer = setInterval(() => { void load(); onChange(); }, 5000);
    return () => clearInterval(timer);
  }, [runs, load, onChange]);

  const mutate = async (operation: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try { await operation(); await load(); onChange(); }
    catch (err) { setError(err instanceof Error ? err.message : "Could not save the change."); }
    finally { setBusy(false); }
  };

  return <div className="space-y-3 text-xs">
    <dl className="flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
      <div><dt className="inline">Task ID: </dt><dd className="inline font-mono">{task.id}</dd></div>
      {task.created_at && <div><dt className="inline">Created: </dt><dd className="inline">{new Date(task.created_at).toLocaleString()}</dd></div>}
      {task.updated_at && <div><dt className="inline">Updated: </dt><dd className="inline">{new Date(task.updated_at).toLocaleString()}</dd></div>}
      {Object.entries(task.attributes ?? {}).map(([key, value]) => <div key={key}><dt className="inline">{key}: </dt><dd className="inline">{typeof value === "object" ? JSON.stringify(value) : String(value)}</dd></div>)}
    </dl>
    <details><summary className="cursor-pointer font-medium">Task prompt</summary><p className="mt-2 whitespace-pre-wrap">{task.prompt}</p></details>
    {scheduledChats.length > 0 && <details><summary className="cursor-pointer font-medium">Previous scheduled chats ({scheduledChats.length})</summary>
      <ul className="mt-2 space-y-1">{scheduledChats.map((chat) => <li key={chat.id}><Link href={`/chat/${chat.id}`} className="text-primary underline">{chat.title}</Link> · {new Date(chat.created_at).toLocaleString()}</li>)}</ul>
    </details>}
    <details><summary className="cursor-pointer font-medium">One-off runs ({runs.length})</summary>
      <p className="my-2 text-muted-foreground">Schedule an extra run without changing the recurring schedule. One-off runs also run when the recurring task is paused.</p>
      <form className="space-y-2" onSubmit={(event) => {
        event.preventDefault();
        void mutate(async () => {
          await autonomousApi.scheduleOneOff(task.id, { run_at: new Date(runAt).toISOString(), ...(reason ? { reason } : {}), ...(message ? { message_template: message } : {}) });
          setRunAt(""); setReason(""); setMessage("");
        });
      }}>
        <Label htmlFor={`run-at-${task.id}`}>Run at (your local time)</Label>
        <Input id={`run-at-${task.id}`} type="datetime-local" value={runAt} onChange={(event) => setRunAt(event.target.value)} required />
        <Label htmlFor={`run-reason-${task.id}`}>Reason (optional)</Label>
        <Input id={`run-reason-${task.id}`} value={reason} onChange={(event) => setReason(event.target.value)} maxLength={200} />
        <Label htmlFor={`run-message-${task.id}`}>Prompt for this run (optional)</Label>
        <Input id={`run-message-${task.id}`} value={message} onChange={(event) => setMessage(event.target.value)} placeholder="Use the task prompt" />
        <Button size="sm" type="submit" disabled={busy || !runAt}>Schedule one-off run</Button>
      </form>
      <ul className="mt-3 space-y-2">{runs.map((run) => <li key={run.one_off_run_id} className="rounded border p-2">
        <span className="font-medium">{run.status}</span> · {new Date(run.run_at).toLocaleString()}
        {run.reason && <p>{run.reason}</p>}
        {run.retry_num != null && <p>Retry {run.retry_num}{run.retry_limit != null ? ` of ${run.retry_limit}` : ""}</p>}
        {run.error && <p className="text-destructive">{run.error}</p>}
      </li>)}</ul>
    </details>
    <details><summary className="cursor-pointer font-medium">Version history ({task.versions?.length ?? 0})</summary>
      <ul className="mt-2 space-y-2">{[...(task.versions ?? [])].reverse().map((version) => <li key={version.version} className="rounded border p-2">
        <p>Version {version.version} · {new Date(version.superseded_at).toLocaleString()}</p>
        <p className="text-muted-foreground">Changed: {version.changed_fields.join(", ")}</p>
        <details className="my-2"><summary className="cursor-pointer">View saved settings</summary><pre className="max-h-64 overflow-auto whitespace-pre-wrap">{JSON.stringify(version.definition, null, 2)}</pre></details>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void mutate(() => autonomousApi.restoreVersion(task.id, version.version))}>Restore version {version.version}</Button>
      </li>)}</ul>
      {task.migration?.events?.map((event, index) => <p key={index} className="mt-2 text-muted-foreground">{String(event.occurred_at ?? "")}: {String(event.event_type ?? "Schedule updated")}</p>)}
    </details>
    {error && <p role="alert" className="text-destructive">{error}</p>}
  </div>;
}
