"use client";

import React, { useRef, useState } from "react";
import Link from "next/link";
import {
  History,
  MessageSquare,
  Pause,
  Pencil,
  Play,
  Trash2,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { humanizeCron } from "@/lib/cron-humanize";
import { cn } from "@/lib/utils";
import { TaskDetailsDialog, type TaskDetailsTab } from "./TaskDetailsDialog";
import { WebhookHookPath } from "./WebhookHookPath";
import {
  ackBadgeFor,
  ackTooltip,
  describeTrigger,
  formatRelative,
} from "./taskPresentation";
import type { AutonomousTask } from "./types";

interface AgentTaskTableProps {
  tasks: AutonomousTask[];
  busyIds: Set<string>;
  runHistoryRefreshKey: number;
  defaultOpenTaskId?: string | null;
  onEdit: (task: AutonomousTask) => void;
  onDelete: (task: AutonomousTask) => void;
  onTrigger: (task: AutonomousTask) => void;
  onToggle?: (task: AutonomousTask) => void;
  onChat?: (task: AutonomousTask) => void;
  onChange?: () => void;
}

type Selection = { taskId: string; tab: TaskDetailsTab };

/** Schedule summaries stay in the agent's table; details open in a bounded dialog. */
export function AgentTaskTable({
  tasks,
  busyIds,
  runHistoryRefreshKey,
  defaultOpenTaskId = null,
  onEdit,
  onDelete,
  onTrigger,
  onToggle,
  onChat,
  onChange,
}: AgentTaskTableProps) {
  const [selection, setSelection] = useState<Selection | null>(() =>
    defaultOpenTaskId ? { taskId: defaultOpenTaskId, tab: "details" } : null,
  );
  const [previousDefaultId, setPreviousDefaultId] = useState(defaultOpenTaskId);
  if (defaultOpenTaskId !== previousDefaultId) {
    setPreviousDefaultId(defaultOpenTaskId);
    if (defaultOpenTaskId)
      setSelection({ taskId: defaultOpenTaskId, tab: "details" });
  }
  const openerRef = useRef<HTMLElement | null>(null);
  const selectedTask = tasks.find((task) => task.id === selection?.taskId);
  const openDetails = (taskId: string, tab: TaskDetailsTab = "details") => {
    openerRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    setSelection({ taskId, tab });
  };

  return (
    <>
      <div className="overflow-x-auto rounded-lg border border-border">
        <table className="w-full min-w-[1050px] table-fixed text-left text-sm">
          <caption className="sr-only">Tasks for this agent</caption>
          <thead className="border-b border-border bg-muted/40 text-xs uppercase text-muted-foreground">
            <tr>
              <th scope="col" className="w-[18%] px-4 py-3 font-medium">
                Task
              </th>
              <th scope="col" className="w-[20%] px-4 py-3 font-medium">
                Schedule
              </th>
              <th scope="col" className="w-[25%] px-4 py-3 font-medium">
                Prompt
              </th>
              <th scope="col" className="w-[14%] px-4 py-3 font-medium">
                Last run
              </th>
              <th scope="col" className="w-[10%] px-4 py-3 font-medium">
                Status
              </th>
              <th scope="col" className="w-[13%] px-4 py-3 font-medium">
                Actions
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {tasks.map((task) => {
              const isBusy = busyIds.has(task.id);
              const ack = ackBadgeFor(task.last_ack);
              const lastRun = task.last_run;
              const cron = task.trigger.type === "cron";
              return (
                <tr key={task.id} className="align-top">
                  <td className="space-y-2 px-4 py-4">
                    <button
                      type="button"
                      onClick={() => openDetails(task.id)}
                      className="block break-words text-left font-medium text-foreground hover:underline"
                    >
                      {task.name}
                    </button>
                    <button
                      type="button"
                      onClick={() => openDetails(task.id, "one-offs")}
                      className="block text-left text-xs text-primary hover:underline"
                    >
                      One-off runs
                      {(task.active_one_off_count ?? 0) > 0
                        ? ` (${task.active_one_off_count} active)`
                        : ""}
                    </button>
                    <div>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-7 px-0 text-xs"
                        onClick={() => openDetails(task.id, "runs")}
                      >
                        <History className="mr-1.5 h-3.5 w-3.5" />
                        History
                      </Button>
                    </div>
                  </td>
                  <td className="space-y-1.5 px-4 py-4">
                    <p
                      className={cn("break-words", cron && "font-mono text-xs")}
                    >
                      {task.trigger.type === "cron"
                        ? task.trigger.schedule
                        : describeTrigger(task.trigger)}
                    </p>
                    {task.trigger.type === "cron" && (
                      <>
                        {task.trigger.semantics === "unix" && (
                          <p className="text-xs text-muted-foreground">
                            {humanizeCron(task.trigger.schedule)}
                          </p>
                        )}
                        <p className="break-words text-xs text-muted-foreground">
                          Timezone: {task.trigger.timezone || "UTC"}
                        </p>
                      </>
                    )}
                    {task.trigger.type === "webhook" && (
                      <WebhookHookPath taskId={task.id} />
                    )}
                    <button
                      type="button"
                      onClick={() => openDetails(task.id, "versions")}
                      className="text-xs text-muted-foreground hover:text-foreground hover:underline"
                    >
                      Version {task.version ?? 1}
                    </button>
                    {task.created_at && (
                      <p
                        className="text-xs text-muted-foreground"
                        title={new Date(task.created_at).toLocaleString()}
                      >
                        Created {formatRelative(task.created_at)}
                      </p>
                    )}
                    {task.next_run && (
                      <p
                        className="text-xs text-muted-foreground"
                        title={new Date(task.next_run).toLocaleString()}
                      >
                        Next run {formatRelative(task.next_run)}
                      </p>
                    )}
                  </td>
                  <td className="px-4 py-4">
                    <button
                      type="button"
                      onClick={() => openDetails(task.id)}
                      aria-label={`View prompt for ${task.name}`}
                      className="w-full rounded-md bg-muted/60 px-3 py-2 text-left text-xs text-muted-foreground hover:bg-muted"
                    >
                      <span className="line-clamp-3 whitespace-pre-wrap break-words">
                        {task.prompt}
                      </span>
                    </button>
                  </td>
                  <td className="space-y-1.5 px-4 py-4">
                    {lastRun ? (
                      <>
                        <p
                          className={cn(
                            "capitalize",
                            lastRun.status === "failed" && "text-destructive",
                          )}
                        >
                          {lastRun.status}
                        </p>
                        {lastRun.started_at && (
                          <p className="text-xs text-muted-foreground">
                            {new Date(lastRun.started_at).toLocaleString()}
                          </p>
                        )}
                        {lastRun.error && (
                          <p
                            className="line-clamp-2 break-words text-xs text-destructive"
                            title={lastRun.error}
                          >
                            {lastRun.error}
                          </p>
                        )}
                      </>
                    ) : (
                      <p className="text-xs text-muted-foreground">
                        No runs yet
                      </p>
                    )}
                  </td>
                  <td className="px-4 py-4">
                    <div className="flex flex-col items-start gap-2">
                      <Badge
                        variant="outline"
                        className={
                          task.enabled
                            ? "border-green-600/30 bg-green-500/10 text-green-600"
                            : "border-amber-600/30 bg-amber-500/10 text-amber-600"
                        }
                      >
                        {task.enabled ? "Enabled" : "Paused"}
                      </Badge>
                      <Badge
                        variant="outline"
                        className={cn("gap-1 text-[10px]", ack.className)}
                        title={ackTooltip(task.last_ack)}
                        data-testid={`autonomous-ack-${ack.status}`}
                      >
                        {ack.icon}
                        {ack.label}
                      </Badge>
                    </div>
                  </td>
                  <td className="px-4 py-4">
                    <div className="flex flex-col items-start gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => onEdit(task)}
                        disabled={isBusy}
                      >
                        <Pencil className="mr-1.5 h-3.5 w-3.5" />
                        Modify
                      </Button>
                      {onToggle && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => onToggle(task)}
                          disabled={isBusy}
                        >
                          {task.enabled ? (
                            <Pause className="mr-1.5 h-3.5 w-3.5" />
                          ) : (
                            <Play className="mr-1.5 h-3.5 w-3.5" />
                          )}
                          {task.enabled ? "Pause" : "Resume"}
                        </Button>
                      )}
                      <div className="flex items-center gap-1">
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8"
                          onClick={() => {
                            onTrigger(task);
                            openDetails(task.id, "runs");
                          }}
                          disabled={isBusy || !task.enabled}
                          aria-label={`Run ${task.name} now`}
                          title={
                            task.enabled
                              ? "Run now"
                              : "Enable the task to run it"
                          }
                        >
                          <Play className="h-3.5 w-3.5" />
                        </Button>
                        {onChat && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8"
                            onClick={() => onChat(task)}
                            disabled={isBusy}
                            aria-label={`Chat with agent about ${task.name}`}
                            title="Chat with agent"
                          >
                            <MessageSquare className="h-3.5 w-3.5" />
                          </Button>
                        )}
                        {task.chat_conversation_id && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8"
                            asChild
                          >
                            <Link
                              href={`/chat/${task.chat_conversation_id}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              aria-label={`Open thread for ${task.name}`}
                              title="Open task thread"
                              data-testid="autonomous-thread-link"
                            >
                              <History className="h-3.5 w-3.5" />
                            </Link>
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 text-destructive hover:bg-destructive/10 hover:text-destructive"
                          onClick={() => onDelete(task)}
                          disabled={isBusy}
                          aria-label={`Delete ${task.name}`}
                          title="Delete task"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {selectedTask && selection && (
        <TaskDetailsDialog
          key={selectedTask.id}
          task={selectedTask}
          open
          onOpenChange={(open) => {
            if (!open) setSelection(null);
          }}
          initialTab={selection.tab}
          refreshKey={runHistoryRefreshKey}
          onChange={onChange}
          onCloseAutoFocus={(event) => {
            if (openerRef.current?.isConnected) {
              event.preventDefault();
              openerRef.current.focus();
            }
          }}
        />
      )}
    </>
  );
}
