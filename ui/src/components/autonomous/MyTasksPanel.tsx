"use client";

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ChevronDown, ChevronRight, RefreshCw } from "lucide-react";

import { Badge, badgeVariants } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";

import { AgentTaskTable } from "./AgentTaskTable";
import { autonomousApi, AutonomousApiError } from "./api";
import { isTaskOwnedByAgent } from "./taskOwnership";
import {
  DEFAULT_WEBHOOK_PROVIDER_OPTIONS,
  TaskFormDialog,
} from "./TaskFormDialog";
import { DEFAULT_MINIMUM_SCHEDULE_INTERVAL_SECONDS } from "./formState";
import type {
  AutonomousTask,
  TaskRunSummary,
  TaskSaveResult,
  WebhookProvider,
} from "./types";

export interface MyTasksAgent {
  id: string;
  name: string;
  owner_team_slug: string | null;
}

interface MyTasksPanelProps {
  /** Agents the caller may schedule against -- sections render one per agent. */
  agents: MyTasksAgent[];
  /** Used to filter the task list down to the caller's own tasks. */
  currentUserEmail: string | null;
}

/**
 * Cross-agent "my autonomous tasks" surface. Replaces the per-agent drawer
 * that used to live on the Agents page: one section per agent the caller can
 * schedule against, including agents with no tasks yet, so the page also
 * answers "which agents can I automate?".
 */
export function MyTasksPanel({ agents, currentUserEmail }: MyTasksPanelProps) {
  const { toast } = useToast();
  // Keep uncertain submissions across dialog and section dismissal for this user.
  const [oneOffRequests] = useState(() => new Map<string, string>());
  useEffect(() => {
    oneOffRequests.clear();
  }, [currentUserEmail, oneOffRequests]);
  const taskRequest = useRef(0);
  const taskRequestInFlight = useRef<number | null>(null);
  const foregroundRequestsInFlight = useRef(0);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [tasks, setTasks] = useState<AutonomousTask[]>([]);
  const [migrationInfo, setMigrationInfo] = useState<{
    owner: string | null;
    count: number;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingTask, setEditingTask] = useState<AutonomousTask | null>(null);
  const [dialogAgentId, setDialogAgentId] = useState<string | null>(null);
  const [runHistoryRefreshKey, setRunHistoryRefreshKey] = useState(0);
  const [latestRuns, setLatestRuns] = useState<Record<
    string,
    TaskRunSummary
  > | null>(null);
  const [runStatusError, setRunStatusError] = useState(false);
  const [minimumScheduleIntervalSeconds, setMinimumScheduleIntervalSeconds] =
    useState(DEFAULT_MINIMUM_SCHEDULE_INTERVAL_SECONDS);
  const [enabledWebhookProviders, setEnabledWebhookProviders] = useState<
    WebhookProvider[]
  >(DEFAULT_WEBHOOK_PROVIDER_OPTIONS);
  // Sections start COLLAPSED: the page can list many agents, and a wall of
  // expanded task lists buries the one the user came for. The header carries a
  // status summary so nothing is hidden without a signal.
  const [expandedAgentIds, setExpandedAgentIds] = useState<Set<string>>(
    new Set(),
  );

  const fetchTasks = useCallback(
    async (options: { silent?: boolean; poll?: boolean } = {}) => {
      if (options.poll && taskRequestInFlight.current === taskRequest.current)
        return;
      const request = ++taskRequest.current;
      taskRequestInFlight.current = request;
      if (!options.silent) {
        foregroundRequestsInFlight.current += 1;
        setLoading(true);
      }
      try {
        const all = await autonomousApi.listTasks();
        if (request !== taskRequest.current) return;
        // This page is always "my tasks", including for admins, so keep only
        // tasks owned by the signed-in user if the backend returns a wider set.
        const mine = currentUserEmail
          ? all.filter((t) => t.owner_id === currentUserEmail)
          : all;
        setTasks(mine);
        setLoadError(null);
        setRefreshError(null);
      } catch (err) {
        if (request !== taskRequest.current) return;
        const message =
          err instanceof AutonomousApiError
            ? err.message
            : "Failed to load autonomous tasks.";
        if (options.silent) setRefreshError(message);
        else {
          setLoadError(message);
          setTasks([]);
        }
      } finally {
        if (taskRequestInFlight.current === request)
          taskRequestInFlight.current = null;
        if (!options.silent) {
          foregroundRequestsInFlight.current -= 1;
          setLoading(foregroundRequestsInFlight.current > 0);
        }
      }
    },
    [currentUserEmail],
  );

  const updateTasks = useCallback(
    (update: React.SetStateAction<AutonomousTask[]>) => {
      taskRequest.current += 1;
      setTasks(update);
    },
    [],
  );

  useEffect(() => {
    void fetchTasks();
  }, [fetchTasks]);

  useEffect(() => {
    let active = true;
    let inFlight = false;
    const load = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const runs = await autonomousApi.listLatestRuns();
        if (!active) return;
        setLatestRuns(
          Object.fromEntries(runs.map((run) => [run.task_id, run])),
        );
        setRunStatusError(false);
      } catch {
        if (!active) return;
        setLatestRuns(null);
        setRunStatusError(true);
      } finally {
        inFlight = false;
      }
    };
    void load();
    const interval = setInterval(() => {
      void load();
      void fetchTasks({ silent: true, poll: true });
    }, 10000);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [runHistoryRefreshKey, currentUserEmail, fetchTasks]);

  useEffect(() => {
    let active = true;
    void autonomousApi
      .getSettings()
      .then((settings) => {
        if (!active) return;
        setMinimumScheduleIntervalSeconds(
          settings.minimum_schedule_interval_seconds,
        );
        setMigrationInfo({
          owner: currentUserEmail,
          count: settings.migrated_schedule_count ?? 0,
        });
        if (settings.enabled_webhook_providers?.length) {
          setEnabledWebhookProviders(settings.enabled_webhook_providers);
        }
      })
      .catch(() => {
        // Keep the chart default in the form. The backend remains authoritative
        // and returns its configured limit if the save is attempted.
      });
    return () => {
      active = false;
    };
  }, [currentUserEmail]);

  const hasPendingAck = useMemo(
    () => tasks.some((task) => task.last_ack?.ack_status === "pending"),
    [tasks],
  );

  useEffect(() => {
    if (!hasPendingAck) return;
    const interval = setInterval(() => {
      void fetchTasks({ silent: true, poll: true });
    }, 5000);
    return () => clearInterval(interval);
  }, [hasPendingAck, fetchTasks]);

  // Agents with tasks first, then empty ones; alphabetical within each group.
  const sections = useMemo(() => {
    const byAgent = agents.map((agent) => ({
      agent,
      available: true,
      tasks: tasks.filter((t) => isTaskOwnedByAgent(t, agent.id)),
    }));
    // Historical tasks remain inspectable after their execution agent is
    // removed or is no longer available for automation.
    for (const task of tasks) {
      if (byAgent.some((section) => section.tasks.includes(task))) continue;
      const id = task.dynamic_agent_id ?? task.agent ?? "";
      let section = byAgent.find((candidate) => candidate.agent.id === id);
      if (!section) {
        section = {
          agent: { id, name: id || "Unassigned agent", owner_team_slug: null },
          available: false,
          tasks: [],
        };
        byAgent.push(section);
      }
      section.tasks.push(task);
    }
    return byAgent.sort((a, b) => {
      const aEmpty = a.tasks.length === 0 ? 1 : 0;
      const bEmpty = b.tasks.length === 0 ? 1 : 0;
      if (aEmpty !== bEmpty) return aEmpty - bEmpty;
      return a.agent.name.localeCompare(b.agent.name);
    });
  }, [agents, tasks]);

  const markBusy = (id: string, busy: boolean) => {
    setBusyIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const toggleSection = (agentId: string) => {
    setExpandedAgentIds((prev) => {
      const next = new Set(prev);
      if (next.has(agentId)) next.delete(agentId);
      else next.add(agentId);
      return next;
    });
  };

  const handleCreate = (agentId: string) => {
    setEditingTask(null);
    setDialogAgentId(agentId);
    setDialogOpen(true);
  };

  const handleEdit = (task: AutonomousTask) => {
    setEditingTask(task);
    setDialogAgentId(task.dynamic_agent_id ?? null);
    setDialogOpen(true);
  };

  const handleSubmitTask = async (
    task: AutonomousTask,
  ): Promise<TaskSaveResult> => {
    if (editingTask) {
      const saved = await autonomousApi.updateTask(editingTask.id, {
        ...editingTask,
        ...task,
        trigger:
          task.trigger?.type === "cron" && editingTask.trigger.type === "cron"
            ? { ...task.trigger, semantics: editingTask.trigger.semantics }
            : (task.trigger ?? editingTask.trigger),
        revision: editingTask.revision,
      });
      const updated = saved.task;
      updateTasks((prev) =>
        prev.map((t) => (t.id === updated.id ? updated : t)),
      );
      toast(`Task "${updated.name}" updated.`, "success");
      return saved;
    } else {
      const created = await autonomousApi.createTask(task);
      updateTasks((prev) => [
        ...prev.filter((existing) => existing.id !== created.task.id),
        created.task,
      ]);
      setRunHistoryRefreshKey((n) => n + 1);
      // Reveal the section the new task landed in -- sections default to
      // collapsed, so otherwise a just-created task would be invisible.
      const createdAgentId = created.task.dynamic_agent_id ?? dialogAgentId;
      if (createdAgentId) {
        setExpandedAgentIds((prev) => new Set(prev).add(createdAgentId));
      }
      toast(`Task "${created.task.name}" created.`, "success");
      return created;
    }
  };

  const handleSaveWebhookSecret = async (
    task: AutonomousTask,
    secret: string,
  ): Promise<AutonomousTask> => {
    if (task.trigger.type !== "webhook") {
      throw new Error("Only webhook tasks have signing secrets.");
    }
    const saved = await autonomousApi.updateTask(task.id, {
      ...task,
      trigger: { ...task.trigger, secret },
    });
    const updated = saved.task;
    updateTasks((prev) =>
      prev.map((existing) => (existing.id === updated.id ? updated : existing)),
    );
    toast("Signing secret saved securely.", "success");
    return updated;
  };

  const handleToggleEnabled = async (task: AutonomousTask) => {
    markBusy(task.id, true);
    try {
      const current = await autonomousApi.getTask(task.id);
      const saved = await autonomousApi.updateTask(task.id, {
        ...current,
        enabled: !task.enabled,
      });
      updateTasks((prev) =>
        prev.map((existing) =>
          existing.id === task.id ? saved.task : existing,
        ),
      );
      toast(
        `Task "${saved.task.name}" ${saved.task.enabled ? "resumed" : "paused"}.`,
        "success",
      );
    } catch (err) {
      toast(
        err instanceof AutonomousApiError
          ? err.message
          : "Failed to update task",
        "error",
      );
    } finally {
      markBusy(task.id, false);
    }
  };

  const handleDelete = async (task: AutonomousTask) => {
    if (!window.confirm(`Delete task "${task.name}"? This cannot be undone.`))
      return;
    markBusy(task.id, true);
    try {
      await autonomousApi.deleteTask(task.id);
      updateTasks((prev) => prev.filter((t) => t.id !== task.id));
      toast(`Task "${task.name}" deleted.`, "success");
    } catch (err) {
      toast(
        err instanceof AutonomousApiError
          ? err.message
          : "Failed to delete task",
        "error",
      );
    } finally {
      markBusy(task.id, false);
    }
  };

  const handleTrigger = async (task: AutonomousTask) => {
    markBusy(task.id, true);
    try {
      await autonomousApi.triggerTask(task.id);
      toast(
        `Triggered "${task.name}". Run history will update shortly.`,
        "success",
      );
      setRunHistoryRefreshKey((n) => n + 1);
      try {
        const refreshed = await autonomousApi.getTask(task.id);
        updateTasks((prev) =>
          prev.map((t) => (t.id === refreshed.id ? refreshed : t)),
        );
      } catch {
        // Non-fatal; the next reload picks up the updated next_run.
      }
    } catch (err) {
      toast(
        err instanceof AutonomousApiError
          ? err.message
          : "Failed to trigger task",
        "error",
      );
    } finally {
      markBusy(task.id, false);
    }
  };

  if (loadError) {
    return (
      <div className="flex items-center gap-2 text-sm text-destructive">
        <span>{loadError}</span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => void fetchTasks()}
        >
          Retry
        </Button>
      </div>
    );
  }

  const migrationNotice = ((migrationInfo &&
    migrationInfo.owner === currentUserEmail &&
    migrationInfo.count > 0) ||
    tasks.some(
      (task) =>
        task.migration?.source === "scheduler" &&
        (!currentUserEmail || task.owner_id === currentUserEmail),
    )) && (
    <p
      role="status"
      className="rounded-md border border-primary/30 bg-primary/5 p-3 text-sm"
    >
      Your scheduled jobs have moved to Autonomous. Their schedules, paused
      states, one-off runs and history have been preserved. Manage them here.
    </p>
  );

  if (agents.length === 0 && tasks.length === 0) {
    return (
      <div className="space-y-3">
        {migrationNotice}
        <div className="rounded-md border border-dashed border-border px-4 py-12 text-center text-sm text-muted-foreground">
          {/* Reached by any member of an autonomous-eligible team before their
            team admin has enabled any individual agent (Layer 2). The nav entry
            is deliberately visible in this state so the ask is discoverable. */}
          No agents have autonomous turned on yet. Ask your team admin to turn
          on autonomous for the agents your team uses.
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {migrationNotice}
      {refreshError && (
        <p role="alert" className="text-sm text-destructive">
          Could not refresh tasks. Your current view is preserved.{" "}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void fetchTasks({ silent: true })}
          >
            Retry refresh
          </Button>
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <dl className="grid flex-1 grid-cols-2 gap-3 lg:grid-cols-4">
          {[
            ["Active", tasks.filter((task) => task.enabled).length],
            ["Paused", tasks.filter((task) => !task.enabled).length],
            [
              "Active one-offs",
              tasks.reduce(
                (count, task) => count + (task.active_one_off_count ?? 0),
                0,
              ),
            ],
            [
              "Failed last run",
              latestRuns
                ? tasks.filter(
                    (task) =>
                      (latestRuns[task.id] ?? task.last_run)?.status ===
                      "failed",
                  ).length
                : "-",
            ],
          ].map(([label, count]) => (
            <div
              key={label}
              className="rounded-lg border border-border bg-card px-4 py-3"
            >
              <dt className="text-xs uppercase text-muted-foreground">
                {label}
              </dt>
              <dd className="mt-1 text-2xl font-semibold">
                {loading ? "-" : count}
              </dd>
            </div>
          ))}
        </dl>
        <Button
          variant="outline"
          size="sm"
          disabled={loading}
          onClick={() => {
            void fetchTasks();
            setRunHistoryRefreshKey((n) => n + 1);
          }}
        >
          <RefreshCw className="mr-2 h-4 w-4" />
          Refresh
        </Button>
      </div>
      {runStatusError && (
        <p role="status" className="text-xs text-muted-foreground">
          Run status could not be loaded. Refresh to retry. Task controls are
          still available.
        </p>
      )}
      {sections.map(({ agent, available, tasks: agentTasks }) => {
        const isExpanded = expandedAgentIds.has(agent.id);
        const activeCount = agentTasks.filter((task) => task.enabled).length;
        const countRuns = (status: "running" | "failed") =>
          latestRuns
            ? agentTasks.filter(
                (task) =>
                  (latestRuns[task.id] ?? task.last_run)?.status === status,
              ).length
            : null;
        const runningCount = countRuns("running");
        const failedCount = countRuns("failed");
        return (
          <section
            key={agent.id}
            className="rounded-lg border border-border bg-card"
          >
            <div className="flex items-center justify-between gap-3 px-4 py-3">
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center gap-2 text-left"
                onClick={() => toggleSection(agent.id)}
                aria-expanded={isExpanded}
              >
                {isExpanded ? (
                  <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
                ) : (
                  <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
                )}
                <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
                  <span
                    className="max-w-full truncate text-sm font-semibold"
                    data-testid="agent-section-name"
                  >
                    {agent.name}
                  </span>
                  {agent.owner_team_slug && (
                    <Badge variant="outline" className="shrink-0 text-[10px]">
                      {agent.owner_team_slug}
                    </Badge>
                  )}
                  {!available && <Badge variant="outline">Unavailable</Badge>}
                  {agentTasks.length === 0 && (
                    <span className="shrink-0 text-xs text-muted-foreground">
                      No tasks
                    </span>
                  )}
                  {agentTasks.length > 0 && (
                    <span className="inline-flex flex-wrap items-center gap-1.5">
                      {[
                        {
                          label: "Active",
                          count: activeCount,
                          title: "Enabled tasks",
                          className:
                            "border-primary/25 bg-primary/10 text-primary",
                        },
                        {
                          label: "Paused",
                          count: agentTasks.length - activeCount,
                          title: "Paused tasks",
                          className: "bg-muted/50 text-muted-foreground",
                        },
                        {
                          label: "Running",
                          count: runningCount,
                          title: "Tasks whose latest run is running",
                          className:
                            "border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300",
                        },
                        {
                          label: "Failed",
                          count: failedCount,
                          title: "Tasks whose latest run failed",
                          className:
                            "border-destructive/25 bg-destructive/10 text-destructive",
                        },
                      ]
                        .filter(({ count }) => count !== null && count > 0)
                        .map(({ label, count, title, className }) => (
                          <span
                            key={label}
                            title={title}
                            className={cn(
                              badgeVariants({ variant: "outline" }),
                              "gap-1.5 whitespace-nowrap font-normal",
                              className,
                            )}
                          >
                            {label}{" "}
                            <span className="font-semibold tabular-nums">
                              {count}
                            </span>
                          </span>
                        ))}
                    </span>
                  )}
                </span>
              </button>
              {available && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => handleCreate(agent.id)}
                >
                  + New task
                </Button>
              )}
            </div>

            {isExpanded && (
              <div className="border-t border-border px-4 py-3">
                {agentTasks.length === 0 ? (
                  <p className="py-6 text-center text-sm text-muted-foreground">
                    {loading
                      ? "Loading…"
                      : "No tasks yet. Create one to get started."}
                  </p>
                ) : (
                  <AgentTaskTable
                    oneOffRequests={oneOffRequests}
                    tasks={agentTasks}
                    busyIds={busyIds}
                    latestRuns={latestRuns}
                    runHistoryRefreshKey={runHistoryRefreshKey}
                    onEdit={handleEdit}
                    onToggleEnabled={handleToggleEnabled}
                    onDelete={handleDelete}
                    onTrigger={handleTrigger}
                    onTaskChange={() => {
                      taskRequest.current += 1;
                      void fetchTasks({ silent: true });
                      setRunHistoryRefreshKey((n) => n + 1);
                    }}
                  />
                )}
              </div>
            )}
          </section>
        );
      })}

      <TaskFormDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        task={editingTask}
        initialAgentId={dialogAgentId}
        // The caller's OTHER task names, so the form can flag a duplicate
        // without counting the task currently being edited as its own clash.
        existingNames={tasks
          .filter((t) => t.id !== editingTask?.id)
          .map((t) => t.name)}
        minimumScheduleIntervalSeconds={minimumScheduleIntervalSeconds}
        enabledWebhookProviders={enabledWebhookProviders}
        onSubmit={handleSubmitTask}
        onSaveWebhookSecret={handleSaveWebhookSecret}
      />
    </div>
  );
}
