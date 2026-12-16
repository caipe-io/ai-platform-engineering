"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { humanizeCron } from "@/lib/cron-humanize";
import { autonomousApi } from "./api";
import { RunHistory } from "./RunHistory";
import { WebhookSetupStep } from "./WebhookSetupStep";
import { describeTrigger } from "./taskPresentation";
import type {
  AutonomousTask,
  DelayedRun,
  ScheduledChat,
  TaskSaveResult,
} from "./types";

export type TaskDetailsView =
  "details" | "history" | "chats" | "one-offs" | "versions";
type TaskDetailsTab = TaskDetailsView;
interface TaskDetailsDialogProps {
  task?: AutonomousTask;
  view: TaskDetailsView;
  refreshKey: number;
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
  onChange?: () => void;
  oneOffRequests?: Map<string, string>;
}
export function TaskDetailsDialog({
  task,
  view,
  refreshKey,
  onClose,
  onCloseAutoFocus,
  onChange,
  oneOffRequests,
}: TaskDetailsDialogProps) {
  const [pendingRequests] = useState(() => new Map<string, string>());
  const [restoring, setRestoring] = useState(false);
  if (!task) return null;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !restoring) onClose();
      }}
    >
      <DialogContent
        onCloseAutoFocus={onCloseAutoFocus}
        aria-busy={restoring}
        className="flex max-h-[85dvh] w-[calc(100%-2rem)] max-w-5xl flex-col overflow-hidden"
      >
        <DialogHeader className="shrink-0 pr-6">
          <DialogTitle className="break-words">{task.name}</DialogTitle>
          <DialogDescription>
            {restoring
              ? "Restoring version. Please wait."
              : "Task details and execution history"}
          </DialogDescription>
        </DialogHeader>
        <TaskDetailsContent
          key={task.id}
          task={task}
          initialTab={view}
          refreshKey={refreshKey}
          onChange={onChange}
          oneOffRequests={oneOffRequests ?? pendingRequests}
          onRestoringChange={setRestoring}
        />
      </DialogContent>
    </Dialog>
  );
}

function historyValue(
  definition: Partial<AutonomousTask>,
  field: string,
): unknown {
  return definition[field as keyof AutonomousTask];
}

function displayValue(value: unknown): string {
  if (value == null) return "Not set";
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

function parseLocalRunAt(value: string): Date {
  const date = new Date(value);
  const localValue =
    [
      date.getFullYear(),
      String(date.getMonth() + 1).padStart(2, "0"),
      String(date.getDate()).padStart(2, "0"),
    ].join("-") +
    "T" +
    [
      String(date.getHours()).padStart(2, "0"),
      String(date.getMinutes()).padStart(2, "0"),
    ].join(":");
  if (!Number.isFinite(date.getTime()) || localValue !== value) {
    throw new Error(
      "This local time does not exist. Choose a valid date and time.",
    );
  }
  return date;
}

function TaskDetailsContent({
  task,
  initialTab,
  refreshKey,
  onChange,
  oneOffRequests,
  onRestoringChange,
}: {
  task: AutonomousTask;
  onChange?: () => void;
  initialTab: TaskDetailsTab;
  refreshKey: number;
  oneOffRequests: Map<string, string>;
  onRestoringChange: (restoring: boolean) => void;
}) {
  const [tab, setTab] = useState<TaskDetailsTab>(initialTab);
  const runRequest = useRef(0);
  const runRequestInFlight = useRef<number | null>(null);
  const chatRequest = useRef(0);
  const [webhookSetup, setWebhookSetup] = useState<TaskSaveResult | null>(null);
  const [runs, setRuns] = useState<DelayedRun[] | null>(null);
  const [scheduledChats, setScheduledChats] = useState<ScheduledChat[] | null>(
    null,
  );
  const [chatError, setChatError] = useState<string | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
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
  const preservedSchedulerRun =
    task.migration?.source === "scheduler" ? task.migration.last_run : null;
  const schedulerLastRun = preservedSchedulerRun
    ? {
        status: preservedSchedulerRun.status === "ok" ? "success" : "failed",
        started_at:
          typeof preservedSchedulerRun.ts === "string"
            ? preservedSchedulerRun.ts
            : undefined,
        error:
          typeof preservedSchedulerRun.error === "string"
            ? preservedSchedulerRun.error
            : undefined,
      }
    : task.migration?.source === "scheduler" && !task.last_run?.run_id
      ? task.last_run
      : null;
  const loadRuns = useCallback(
    async (supersede = true) => {
      if (!supersede && runRequestInFlight.current === runRequest.current)
        return;
      const request = ++runRequest.current;
      runRequestInFlight.current = request;
      try {
        const response = await autonomousApi.listDelayedRuns(task.id);
        if (request !== runRequest.current) return;
        setRuns(response.items);
        setRunError(null);
      } catch (err) {
        if (request !== runRequest.current) return;
        setRunError(
          err instanceof Error ? err.message : "Could not load one-off runs.",
        );
      } finally {
        if (runRequestInFlight.current === request)
          runRequestInFlight.current = null;
      }
    },
    [task.id],
  );
  const loadChats = useCallback(async () => {
    const request = ++chatRequest.current;
    try {
      const response = await autonomousApi.listScheduledChats(task.id);
      if (request !== chatRequest.current) return;
      setScheduledChats(response);
      setChatError(null);
    } catch (err) {
      if (request !== chatRequest.current) return;
      setChatError(
        err instanceof Error
          ? err.message
          : "Could not load previous scheduled chats.",
      );
    }
  }, [task.id]);
  useEffect(
    () => () => {
      runRequest.current += 1;
      chatRequest.current += 1;
    },
    [],
  );
  useEffect(() => {
    if (tab === "one-offs") void loadRuns();
  }, [tab, loadRuns]);
  useEffect(() => {
    if (tab !== "chats") return;
    void loadChats();
    return () => {
      chatRequest.current += 1;
    };
  }, [tab, loadChats]);
  useEffect(() => {
    if (
      tab !== "one-offs" ||
      !runs?.some((run) => run.status === "pending" || run.status === "claimed")
    )
      return;
    const timer = setInterval(() => {
      void loadRuns(false);
    }, 5000);
    return () => clearInterval(timer);
  }, [tab, runs, loadRuns]);
  const mutate = async (operation: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await operation();
      if (tab === "one-offs") await loadRuns();
      onChange?.();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not save the change.",
      );
    } finally {
      setBusy(false);
    }
  };
  if (webhookSetup) {
    return (
      <div className="min-h-0 overflow-y-auto">
        <WebhookSetupStep
          task={webhookSetup.task}
          generatedSecret={webhookSetup.webhookSetupSecret}
          webhookUrl={`/api/v1/hooks/${encodeURIComponent(task.id)}`}
          onSaveProviderSecret={async (secret) => {
            const restored = webhookSetup.task;
            if (restored.trigger.type !== "webhook") return;
            const saved = await autonomousApi.updateTask(restored.id, {
              ...restored,
              trigger: { ...restored.trigger, secret },
            });
            setWebhookSetup(saved);
            onChange?.();
          }}
          onDone={() => setWebhookSetup(null)}
        />
      </div>
    );
  }
  return (
    <Tabs
      value={tab}
      onValueChange={(value) => {
        setTab(value as TaskDetailsTab);
        setError(null);
      }}
      className="flex min-h-0 flex-1 flex-col"
    >
      <TabsList
        indicator="none"
        className="h-auto w-full shrink-0 justify-start overflow-x-auto bg-transparent p-0"
      >
        <TabsTrigger value="details" className="shrink-0">
          Details
        </TabsTrigger>
        <TabsTrigger value="history" className="shrink-0">
          Run history
        </TabsTrigger>
        {task.migration?.source === "scheduler" && (
          <TabsTrigger value="chats" className="shrink-0">
            Previous chats{scheduledChats ? ` (${scheduledChats.length})` : ""}
          </TabsTrigger>
        )}
        <TabsTrigger value="one-offs" className="shrink-0">
          One-off runs{runs ? ` (${runs.length})` : ""}
        </TabsTrigger>
        <TabsTrigger value="versions" className="shrink-0">
          Version history ({versions.length})
        </TabsTrigger>
      </TabsList>
      <div
        className="min-h-0 overflow-y-auto px-1 pb-1 pt-3"
        data-testid="task-details-scroll"
        tabIndex={0}
        aria-label="Task details content"
      >
        <TabsContent value="details" className="mt-0">
          {task.chat_conversation_id && (
            <Link
              className="inline-block text-sm text-primary hover:underline"
              href={`/chat/${task.chat_conversation_id}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              Open task chat
            </Link>
          )}

          {schedulerLastRun && (
            <section
              className="my-4 space-y-2 rounded-md border border-border p-3 text-sm"
              aria-label="Last Scheduler run"
            >
              <h3 className="font-medium">Last Scheduler run</h3>
              <p
                className={
                  schedulerLastRun.status === "failed"
                    ? "text-destructive"
                    : "text-muted-foreground"
                }
              >
                <span className="capitalize">{schedulerLastRun.status}</span>
                {schedulerLastRun.started_at && (
                  <>
                    {" · "}
                    <time dateTime={schedulerLastRun.started_at}>
                      {new Date(schedulerLastRun.started_at).toLocaleString()}
                    </time>
                  </>
                )}
              </p>
              {schedulerLastRun.error && (
                <p className="whitespace-pre-wrap break-words text-destructive">
                  {schedulerLastRun.error}
                </p>
              )}
            </section>
          )}
          <dl className="grid gap-4 text-sm sm:grid-cols-2">
            <div>
              <dt className="block">Schedule: </dt>
              <dd className="block break-words">
                {describeTrigger(task.trigger)}
                {cronDescription ? ` (${cronDescription})` : ""}
              </dd>
            </div>
            {task.trigger.type === "cron" && (
              <div>
                <dt className="block">Timezone: </dt>
                <dd className="block break-words">
                  {task.trigger.timezone || "UTC"}
                </dd>
              </div>
            )}
            <div>
              <dt className="block">Version: </dt>
              <dd className="block break-words">{task.version ?? 1}</dd>
            </div>
            <div>
              <dt className="block">Task ID: </dt>
              <dd className="block break-all font-mono text-xs">{task.id}</dd>
            </div>
            {task.created_at && (
              <div>
                <dt className="block">Created: </dt>
                <dd className="block break-words">
                  {new Date(task.created_at).toLocaleString()}
                </dd>
              </div>
            )}
            {task.updated_at && (
              <div>
                <dt className="block">Updated: </dt>
                <dd className="block break-words">
                  {new Date(task.updated_at).toLocaleString()}
                </dd>
              </div>
            )}
            {Object.entries(task.attributes ?? {}).map(([key, value]) => (
              <div key={key}>
                <dt className="block">{key}: </dt>
                <dd className="block break-words">
                  {typeof value === "object"
                    ? JSON.stringify(value)
                    : String(value)}
                </dd>
              </div>
            ))}
          </dl>
          <section className="mt-6 space-y-2">
            <h3 className="text-sm font-medium">Task prompt</h3>
            <p className="whitespace-pre-wrap break-words rounded-md bg-muted/50 p-3 text-sm">
              {task.prompt}
            </p>
          </section>
        </TabsContent>
        <TabsContent value="history" className="mt-0">
          <RunHistory
            taskId={task.id}
            triggerType={task.trigger.type}
            refreshKey={refreshKey}
            allowFollowUp
          />
        </TabsContent>
        <TabsContent value="chats" className="mt-0">
          {chatError && (
            <div>
              <p role="alert" className="text-sm text-destructive">
                {chatError}
              </p>
              <Button
                size="sm"
                variant="outline"
                onClick={() => void loadChats()}
              >
                Retry loading previous chats
              </Button>
            </div>
          )}
          {scheduledChats === null && !chatError && (
            <p role="status" className="text-sm text-muted-foreground">
              Loading previous chats…
            </p>
          )}
          {scheduledChats?.length === 0 && (
            <p className="text-sm text-muted-foreground">
              No previous scheduled chats.
            </p>
          )}
          {scheduledChats && scheduledChats.length > 0 && (
            <ul
              className="divide-y divide-border"
              aria-label="Previous scheduled chats"
            >
              {scheduledChats.map((chat) => (
                <li key={chat.id} className="flex flex-col gap-1 py-3">
                  <Link
                    href={`/chat/${encodeURIComponent(chat.id)}`}
                    className="break-words text-sm font-medium text-primary hover:underline"
                  >
                    {chat.title}
                  </Link>
                  <time
                    dateTime={chat.created_at}
                    className="text-xs text-muted-foreground"
                  >
                    {new Date(chat.created_at).toLocaleString()}
                  </time>
                </li>
              ))}
            </ul>
          )}
        </TabsContent>
        <TabsContent value="one-offs" className="mt-0 text-sm">
          {runError && (
            <div>
              <p role="alert" className="text-destructive">
                {runError}
              </p>
              <Button
                size="sm"
                variant="outline"
                onClick={() => void loadRuns()}
              >
                Retry loading one-off runs
              </Button>
            </div>
          )}
          {runs === null && !runError && (
            <p role="status" className="text-muted-foreground">
              Loading one-off runs…
            </p>
          )}
          <p className="my-2 text-muted-foreground">
            Schedule an extra run without changing the recurring schedule.
            One-off runs also run when the recurring task is paused.
          </p>
          <form
            className="space-y-2"
            onSubmit={(event) => {
              event.preventDefault();
              void mutate(async () => {
                const date = parseLocalRunAt(runAt);
                const payload = {
                  run_at: date.toISOString(),
                  ...(reason ? { reason } : {}),
                  ...(message ? { message_template: message } : {}),
                };
                const key = JSON.stringify([
                  task.owner_sub ?? task.owner_id,
                  task.id,
                  payload,
                ]);
                let requestId = oneOffRequests.get(key);
                if (!requestId) {
                  requestId = crypto.randomUUID();
                  oneOffRequests.set(key, requestId);
                }
                await autonomousApi.scheduleOneOff(task.id, {
                  ...payload,
                  request_id: requestId,
                });
                if (oneOffRequests.get(key) === requestId)
                  oneOffRequests.delete(key);
                setRunAt("");
                setReason("");
                setMessage("");
              });
            }}
          >
            <Label htmlFor={`run-at-${task.id}`}>
              Run at (your local time)
            </Label>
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
            {(runs ?? []).map((run) => (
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
                  <p>Run ID: {run.one_off_run_id}</p>
                  {run.job_name && <p>Previous runner job: {run.job_name}</p>}
                  {run.completed_at && (
                    <p>
                      Completed: {new Date(run.completed_at).toLocaleString()}
                    </p>
                  )}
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

          {runs?.length === 0 && (
            <p className="mt-3 text-muted-foreground">No one-off runs yet.</p>
          )}
        </TabsContent>
        <TabsContent value="versions" className="mt-0 text-sm">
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
                          <th
                            scope="row"
                            className="break-words pr-2 font-normal"
                          >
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
                    void mutate(async () => {
                      onRestoringChange(true);
                      try {
                        const saved = await autonomousApi.restoreVersion(
                          task.id,
                          version.version,
                        );
                        if (saved.webhookSetupRequired) setWebhookSetup(saved);
                      } finally {
                        onRestoringChange(false);
                      }
                    })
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
          {versions.length === 0 && (
            <p className="text-muted-foreground">No previous versions.</p>
          )}
        </TabsContent>
        {error && (
          <p role="alert" className="mt-3 text-sm text-destructive">
            {error}
          </p>
        )}
      </div>
    </Tabs>
  );
}
