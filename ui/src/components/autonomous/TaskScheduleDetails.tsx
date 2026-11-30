"use client";

import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { humanizeCron } from "@/lib/cron-humanize";
import { autonomousApi } from "./api";
import { describeTrigger } from "./taskPresentation";
import type { AutonomousTask, DelayedRun } from "./types";

function historyValue(
  definition: Partial<AutonomousTask>,
  field: string,
): unknown {
  if (field === "cron")
    return definition.trigger?.type === "cron"
      ? definition.trigger.schedule
      : undefined;
  if (field === "tz")
    return definition.trigger?.type === "cron"
      ? definition.trigger.timezone
      : undefined;
  const aliases: Record<string, keyof AutonomousTask> = {
    title: "name",
    agent_id: "dynamic_agent_id",
    message_template: "prompt",
  };
  return definition[aliases[field] ?? (field as keyof AutonomousTask)];
}

function displayValue(value: unknown): string {
  if (value == null) return "Not set";
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

export function TaskScheduleDetails({
  task,
  onChange,
}: {
  task: AutonomousTask;
  onChange: () => void;
}) {
  const [runs, setRuns] = useState<DelayedRun[]>([]);
  const [scheduledChats, setScheduledChats] = useState<
    Array<{ id: string; title: string; created_at: string }>
  >([]);
  const [runAt, setRunAt] = useState("");
  const [reason, setReason] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const versions = [...(task.versions ?? [])].sort(
    (a, b) => a.version - b.version,
  );
  const cronDescription =
    task.trigger.type === "cron" && task.trigger.semantics === "unix"
      ? humanizeCron(task.trigger.schedule)
      : null;
  const load = useCallback(async () => {
    try {
      setRuns((await autonomousApi.listDelayedRuns(task.id)).items);
      setError(null);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not load one-off runs.",
      );
    }
  }, [task.id]);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (!task.migration) return;
    void autonomousApi
      .listScheduledChats(task.id)
      .then(setScheduledChats)
      .catch((err) => {
        setError(
          err instanceof Error
            ? err.message
            : "Could not load previous scheduled chats.",
        );
      });
  }, [task.id, task.migration]);
  useEffect(() => {
    if (
      !runs.some((run) => run.status === "pending" || run.status === "claimed")
    )
      return;
    const timer = setInterval(() => {
      void load();
      onChange();
    }, 5000);
    return () => clearInterval(timer);
  }, [runs, load, onChange]);

  const mutate = async (operation: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await operation();
      await load();
      onChange();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not save the change.",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3 text-xs">
      <dl className="flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
        <div>
          <dt className="inline">Schedule: </dt>
          <dd className="inline">
            {describeTrigger(task.trigger)}
            {cronDescription ? ` (${cronDescription})` : ""}
          </dd>
        </div>
        {task.trigger.type === "cron" && (
          <div>
            <dt className="inline">Timezone: </dt>
            <dd className="inline">{task.trigger.timezone || "UTC"}</dd>
          </div>
        )}
        <div>
          <dt className="inline">Version: </dt>
          <dd className="inline">{task.version ?? 1}</dd>
        </div>
        <div>
          <dt className="inline">Task ID: </dt>
          <dd className="inline font-mono">{task.id}</dd>
        </div>
        {task.created_at && (
          <div>
            <dt className="inline">Created: </dt>
            <dd className="inline">
              {new Date(task.created_at).toLocaleString()}
            </dd>
          </div>
        )}
        {task.updated_at && (
          <div>
            <dt className="inline">Updated: </dt>
            <dd className="inline">
              {new Date(task.updated_at).toLocaleString()}
            </dd>
          </div>
        )}
        {Object.entries(task.attributes ?? {}).map(([key, value]) => (
          <div key={key}>
            <dt className="inline">{key}: </dt>
            <dd className="inline">
              {typeof value === "object"
                ? JSON.stringify(value)
                : String(value)}
            </dd>
          </div>
        ))}
      </dl>
      <details>
        <summary className="cursor-pointer font-medium">Task prompt</summary>
        <p className="mt-2 whitespace-pre-wrap">{task.prompt}</p>
      </details>
      {scheduledChats.length > 0 && (
        <details>
          <summary className="cursor-pointer font-medium">
            Previous scheduled chats ({scheduledChats.length})
          </summary>
          <ul className="mt-2 space-y-1">
            {scheduledChats.map((chat) => (
              <li key={chat.id}>
                <Link
                  href={`/chat/${chat.id}`}
                  className="text-primary underline"
                >
                  {chat.title}
                </Link>{" "}
                · {new Date(chat.created_at).toLocaleString()}
              </li>
            ))}
          </ul>
        </details>
      )}
      <details>
        <summary className="cursor-pointer font-medium">
          One-off runs ({runs.length})
        </summary>
        <p className="my-2 text-muted-foreground">
          Schedule an extra run without changing the recurring schedule. One-off
          runs also run when the recurring task is paused.
        </p>
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            void mutate(async () => {
              await autonomousApi.scheduleOneOff(task.id, {
                run_at: new Date(runAt).toISOString(),
                ...(reason ? { reason } : {}),
                ...(message ? { message_template: message } : {}),
              });
              setRunAt("");
              setReason("");
              setMessage("");
            });
          }}
        >
          <Label htmlFor={`run-at-${task.id}`}>Run at (your local time)</Label>
          <Input
            id={`run-at-${task.id}`}
            type="datetime-local"
            value={runAt}
            onChange={(event) => setRunAt(event.target.value)}
            required
          />
          <Label htmlFor={`run-reason-${task.id}`}>Reason (optional)</Label>
          <Input
            id={`run-reason-${task.id}`}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            maxLength={200}
          />
          <Label htmlFor={`run-message-${task.id}`}>
            Prompt for this run (optional)
          </Label>
          <Input
            id={`run-message-${task.id}`}
            value={message}
            onChange={(event) => setMessage(event.target.value)}
            placeholder="Use the task prompt"
          />
          <Button size="sm" type="submit" disabled={busy || !runAt}>
            Schedule one-off run
          </Button>
        </form>
        <ul className="mt-3 space-y-2">
          {runs.map((run) => (
            <li key={run.one_off_run_id} className="rounded border p-2">
              <span className="font-medium">{run.status}</span> ·{" "}
              {new Date(run.run_at).toLocaleString()}
              {run.reason && <p>{run.reason}</p>}
              {run.retry_num != null && (
                <p>
                  Retry {run.retry_num}
                  {run.retry_limit != null ? ` of ${run.retry_limit}` : ""}
                </p>
              )}
              {run.http_status != null && <p>HTTP {run.http_status}</p>}
              {run.error && <p className="text-destructive">{run.error}</p>}
              <details className="mt-1">
                <summary className="cursor-pointer">Run details</summary>
                <p>Request: {run.one_off_run_id}</p>
                {run.completed_at && (
                  <p>
                    Completed: {new Date(run.completed_at).toLocaleString()}
                  </p>
                )}
                {run.job_name && <p>Previous runner job: {run.job_name}</p>}
                {run.message_template && (
                  <p className="whitespace-pre-wrap">
                    Prompt: {run.message_template}
                  </p>
                )}
                {Object.keys(run.metadata ?? {}).length > 0 && (
                  <pre className="max-h-48 overflow-auto whitespace-pre-wrap">
                    {JSON.stringify(run.metadata, null, 2)}
                  </pre>
                )}
              </details>
            </li>
          ))}
        </ul>
      </details>
      <details>
        <summary className="cursor-pointer font-medium">
          Version history ({task.versions?.length ?? 0})
        </summary>
        <ul className="mt-2 space-y-2">
          {[...versions].reverse().map((version) => (
            <li key={version.version} className="rounded border p-2">
              <p>
                Version {version.version} ·{" "}
                {new Date(version.superseded_at).toLocaleString()}
              </p>
              <p className="text-muted-foreground">
                Changed: {version.changed_fields.join(", ")}
              </p>
              {version.changed_fields.length > 0 && (
                <table className="my-2 w-full table-fixed text-left">
                  <caption className="sr-only">
                    Changes after version {version.version}
                  </caption>
                  <thead>
                    <tr>
                      <th className="w-1/5">Setting</th>
                      <th>Before</th>
                      <th>After</th>
                    </tr>
                  </thead>
                  <tbody>
                    {version.changed_fields.map((field) => (
                      <tr key={field} className="align-top">
                        <th className="break-words pr-2 font-normal">
                          {field.replaceAll("_", " ")}
                        </th>
                        <td className="pr-2">
                          <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-words">
                            {displayValue(
                              historyValue(version.definition, field),
                            )}
                          </pre>
                        </td>
                        <td>
                          <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-words">
                            {displayValue(
                              historyValue(
                                versions.find(
                                  (next) => next.version > version.version,
                                )?.definition ?? task,
                                field,
                              ),
                            )}
                          </pre>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              <details className="my-2">
                <summary className="cursor-pointer">
                  View saved settings
                </summary>
                <pre className="max-h-64 overflow-auto whitespace-pre-wrap">
                  {JSON.stringify(version.definition, null, 2)}
                </pre>
              </details>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void mutate(() =>
                    autonomousApi.restoreVersion(task.id, version.version),
                  )
                }
              >
                Restore version {version.version}
              </Button>
            </li>
          ))}
        </ul>
        {task.migration?.events?.map((event, index) => (
          <details key={index} className="mt-2 text-muted-foreground">
            <summary className="cursor-pointer">
              {String(event.occurred_at ?? "")}:{" "}
              {String(event.event_type ?? "Schedule updated")}
            </summary>
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap">
              {JSON.stringify(event, null, 2)}
            </pre>
          </details>
        ))}
      </details>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
