"use client";

import Link from "next/link";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { RunHistory } from "./RunHistory";
import { WebhookHookPath } from "./WebhookHookPath";
import { ackTooltip, describeTrigger, formatNextRun } from "./taskPresentation";
import type { AutonomousTask } from "./types";

export type TaskDetailsView = "details" | "history";

interface TaskDetailsDialogProps {
  task?: AutonomousTask;
  view: TaskDetailsView;
  refreshKey: number;
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
}

export function TaskDetailsDialog({
  task,
  view,
  refreshKey,
  onClose,
  onCloseAutoFocus,
}: TaskDetailsDialogProps) {
  if (!task) return null;
  const timezone =
    task.trigger.type === "cron" ? (task.trigger.timezone ?? "UTC") : undefined;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        className="flex max-h-[85dvh] max-w-4xl flex-col overflow-hidden"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <DialogHeader className="shrink-0 pr-6">
          <DialogTitle className="break-words">{task.name}</DialogTitle>
          <DialogDescription>
            Task details and execution history
          </DialogDescription>
        </DialogHeader>
        <Tabs
          key={task.id}
          defaultValue={view}
          className="flex min-h-0 flex-col"
        >
          <TabsList className="shrink-0 self-start">
            <TabsTrigger value="details">Details</TabsTrigger>
            <TabsTrigger value="history">Run history</TabsTrigger>
          </TabsList>
          <div
            className="min-h-0 overflow-y-auto overscroll-contain pr-2"
            data-testid="task-details-scroll"
          >
            <TabsContent value="details" className="space-y-5 break-words">
              {task.description && (
                <p className="text-sm text-muted-foreground">
                  {task.description}
                </p>
              )}
              <dl className="grid grid-cols-1 gap-4 text-sm sm:grid-cols-2">
                <div>
                  <dt className="text-muted-foreground">Status</dt>
                  <dd>{task.enabled ? "Enabled" : "Paused"}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Schedule</dt>
                  <dd className="font-mono">{describeTrigger(task.trigger)}</dd>
                  {timezone && <dd>Timezone: {timezone}</dd>}
                </div>
                <div>
                  <dt className="text-muted-foreground">Next run</dt>
                  <dd>
                    {task.next_run
                      ? formatNextRun(task.next_run, timezone)
                      : task.enabled
                        ? "No scheduled run"
                        : "Schedule paused"}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Task ID</dt>
                  <dd className="font-mono">{task.id}</dd>
                </div>
              </dl>
              <div>
                <h3 className="mb-2 text-sm font-medium">Task prompt</h3>
                <pre className="whitespace-pre-wrap break-words rounded-md bg-muted p-3 font-mono text-xs">
                  {task.prompt}
                </pre>
              </div>
              {task.trigger.type === "webhook" && (
                <WebhookHookPath taskId={task.id} />
              )}
              <details className="text-xs text-muted-foreground">
                <summary className="cursor-pointer">Pre-flight details</summary>
                <p className="mt-2 whitespace-pre-wrap">
                  {ackTooltip(task.last_ack)}
                </p>
              </details>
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
            </TabsContent>
            <TabsContent value="history">
              <RunHistory
                taskId={task.id}
                triggerType={task.trigger.type}
                refreshKey={refreshKey}
                allowFollowUp
              />
            </TabsContent>
          </div>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
