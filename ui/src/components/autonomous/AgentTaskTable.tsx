"use client";

import React, { useRef, useState } from "react";
import {
  AlertTriangle,
  History,
  Pause,
  Pencil,
  Play,
  Trash2,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { humanizeCron } from "@/lib/cron-humanize";
import { TaskDetailsDialog, type TaskDetailsView } from "./TaskDetailsDialog";
import {
  ackBadgeFor,
  ackTooltip,
  describeTrigger,
  formatNextRun,
  formatRelative,
} from "./taskPresentation";
import type { AutonomousTask, TaskRunSummary } from "./types";

interface AgentTaskTableProps {
  tasks: AutonomousTask[];
  busyIds: Set<string>;
  latestRuns: Record<string, TaskRunSummary> | null;
  runHistoryRefreshKey: number;
  onTaskChange?: () => void;
  onEdit: (task: AutonomousTask) => void;
  onToggleEnabled: (task: AutonomousTask) => void;
  onDelete: (task: AutonomousTask) => void;
  onTrigger: (task: AutonomousTask) => void;
  oneOffRequests?: Map<string, string>;
}

export function AgentTaskTable({
  tasks,
  busyIds,
  latestRuns,
  runHistoryRefreshKey,
  onTaskChange,
  onEdit,
  onToggleEnabled,
  onDelete,
  onTrigger,
  oneOffRequests,
}: AgentTaskTableProps) {
  const [selection, setSelection] = useState<{
    id: string;
    view: TaskDetailsView;
  } | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const selectedTask = tasks.find((task) => task.id === selection?.id);
  const open = (
    task: AutonomousTask,
    view: TaskDetailsView,
    trigger: HTMLButtonElement,
  ) => {
    opener.current = trigger;
    setSelection({ id: task.id, view });
  };

  return (
    <>
      <div className="overflow-x-auto rounded-lg border border-border">
        <table
          aria-label="Autonomous tasks"
          className="w-full min-w-[960px] table-fixed text-left text-sm"
        >
          <thead className="bg-muted/50 text-xs uppercase text-muted-foreground">
            <tr>
              {[
                "Task",
                "Schedule",
                "Prompt",
                "Last run",
                "Status",
                "Actions",
              ].map((heading, i) => (
                <th
                  key={heading}
                  scope="col"
                  className={`px-4 py-3 font-medium ${i === 2 ? "w-[24%]" : i === 5 ? "w-36" : ""}`}
                >
                  {heading}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {tasks.map((task) => {
              const busy = busyIds.has(task.id);
              const run = latestRuns?.[task.id] ?? task.last_run;
              const ack = ackBadgeFor(task.last_ack);
              const timezone =
                task.trigger.type === "cron"
                  ? (task.trigger.timezone ?? "UTC")
                  : undefined;
              return (
                <tr key={task.id} className="align-top">
                  <td className="space-y-2 px-4 py-4">
                    <button
                      type="button"
                      className="break-words text-left font-medium text-primary hover:underline focus-visible:underline"
                      onClick={(event) =>
                        open(task, "details", event.currentTarget)
                      }
                    >
                      {task.name}
                    </button>
                    {task.description && (
                      <p className="line-clamp-2 break-words text-xs text-muted-foreground">
                        {task.description}
                      </p>
                    )}
                    <button
                      type="button"
                      className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                      onClick={(event) =>
                        open(task, "history", event.currentTarget)
                      }
                    >
                      <History className="h-3.5 w-3.5" /> Run history
                    </button>
                  </td>
                  <td className="space-y-1 px-4 py-4 text-xs text-muted-foreground">
                    <p className="break-words font-mono text-foreground">
                      {task.trigger.type === "cron"
                        ? task.trigger.schedule
                        : describeTrigger(task.trigger)}
                    </p>
                    {task.trigger.type === "cron" && (
                      <p>
                        {humanizeCron(
                          task.trigger.schedule,
                          task.trigger.semantics ?? "apscheduler",
                        ) ?? "Custom schedule"}
                      </p>
                    )}
                    {timezone && <p>Timezone: {timezone}</p>}
                    {task.next_run && (
                      <p>
                        Next: {formatNextRun(task.next_run, timezone)} (
                        {formatRelative(task.next_run)})
                      </p>
                    )}
                  </td>
                  <td className="px-4 py-4">
                    <p className="line-clamp-3 whitespace-pre-wrap break-words rounded-md bg-muted/60 px-3 py-2 font-mono text-xs text-muted-foreground">
                      {task.prompt}
                    </p>
                  </td>
                  <td className="px-4 py-4">
                    <button
                      type="button"
                      className="space-y-1 text-left text-xs hover:underline"
                      aria-label={
                        run?.status === "failed"
                          ? `View failed last run for ${task.name}`
                          : undefined
                      }
                      onClick={(event) =>
                        open(
                          task,
                          task.migration && run && !run.run_id
                            ? "details"
                            : "history",
                          event.currentTarget,
                        )
                      }
                    >
                      <span
                        className={`flex items-center gap-1 capitalize ${run?.status === "failed" ? "font-medium text-destructive" : ""}`}
                      >
                        {run?.status === "failed" && (
                          <AlertTriangle
                            aria-hidden="true"
                            className="h-3.5 w-3.5"
                          />
                        )}
                        {run
                          ? run.status
                          : latestRuns
                            ? "No runs yet"
                            : "Run status unavailable"}
                      </span>
                      {run && (
                        <>
                          <span className="block text-muted-foreground">
                            {formatRelative(run.started_at)}
                          </span>
                          <time
                            dateTime={run.started_at}
                            className="block text-muted-foreground"
                          >
                            {formatNextRun(run.started_at, timezone)}
                          </time>
                        </>
                      )}
                    </button>
                  </td>
                  <td className="space-y-2 px-4 py-4">
                    <Badge variant={task.enabled ? "default" : "secondary"}>
                      {task.enabled ? "Enabled" : "Paused"}
                    </Badge>
                    <Badge
                      variant="outline"
                      className={`gap-1 text-[10px] ${ack.className}`}
                      title={ackTooltip(task.last_ack)}
                    >
                      {ack.icon}
                      {ack.label}
                    </Badge>
                  </td>
                  <td className="px-3 py-3">
                    <div className="flex flex-col items-stretch gap-1">
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => onEdit(task)}
                      >
                        <Pencil className="mr-1 h-3.5 w-3.5" />
                        Edit
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => onToggleEnabled(task)}
                      >
                        {task.enabled ? (
                          <Pause className="mr-1 h-3.5 w-3.5" />
                        ) : (
                          <Play className="mr-1 h-3.5 w-3.5" />
                        )}
                        {task.enabled ? "Pause" : "Resume"}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={
                          busy ||
                          (!task.enabled && task.trigger.type === "webhook")
                        }
                        title="Run once without changing the schedule"
                        onClick={() => onTrigger(task)}
                      >
                        <Play className="mr-1 h-3.5 w-3.5" />
                        Run now
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="text-destructive hover:text-destructive"
                        disabled={busy}
                        onClick={() => onDelete(task)}
                      >
                        <Trash2 className="mr-1 h-3.5 w-3.5" />
                        Delete
                      </Button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <TaskDetailsDialog
        oneOffRequests={oneOffRequests}
        onChange={onTaskChange}
        task={selectedTask}
        view={selection?.view ?? "details"}
        refreshKey={runHistoryRefreshKey}
        onClose={() => setSelection(null)}
        onCloseAutoFocus={(event) => {
          if (opener.current?.isConnected) {
            event.preventDefault();
            opener.current.focus();
          }
        }}
      />
    </>
  );
}
