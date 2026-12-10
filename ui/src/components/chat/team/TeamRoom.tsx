"use client";

import { ArrowLeft, Check } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { agentMentionColor } from "@/lib/agent-mention-colors";
import type { SlimTeamActivityDetails, SlimTeamActivitySummary } from "@/lib/chat-coordination";
import { buildTeamView, links, progressText, type TeamMemberStatus, type TeamView } from "@/lib/coordination/team-view";
import { cn } from "@/lib/utils";
import { TEAM_ROOM_ID } from "./TeamCard";
import { TeamGraph } from "./TeamGraph";

const STATUS_TEXT: Record<TeamMemberStatus, string> = {
  queued: "Queued",
  working: "Working",
  finished: "Finished",
  didNotFinish: "Didn't finish",
};
const LONG_TEXT = 280;

function PlainText({ text }: { text: string }) {
  if (text.length <= LONG_TEXT) return <p className="whitespace-pre-wrap break-words text-sm">{text}</p>;
  return (
    <details className="group">
      <summary className="cursor-pointer list-none text-sm [&::-webkit-details-marker]:hidden">
        <span className="whitespace-pre-wrap break-words group-open:hidden">{text.slice(0, LONG_TEXT).trimEnd()}… </span>
        <span className="text-xs font-medium text-primary group-open:hidden">Show more</span>
        <span className="hidden text-xs font-medium text-primary group-open:inline">Show less</span>
      </summary>
      <p className="whitespace-pre-wrap break-words text-sm">{text}</p>
    </details>
  );
}

function Members({ view, handles }: { view: TeamView; handles: string[] }) {
  return (
    <ul aria-label="Teammates" className="space-y-1">
      {view.teammates.map(member => (
        <li key={member.handle} className="flex min-w-0 items-baseline justify-between gap-2 text-xs">
          <span className={cn("truncate font-medium", agentMentionColor(member.handle, handles))}>@{member.handle}</span>
          <span className="shrink-0 text-muted-foreground">{STATUS_TEXT[member.status]}{member.action ? ` · ${member.action}` : ""}</span>
        </li>
      ))}
    </ul>
  );
}

function Thread({ view, handles }: { view: TeamView; handles: string[] }) {
  return (
    <ol aria-label="Team thread" className="divide-y divide-border/50">
      {view.messages.map(message => (
        <li key={message.id} className="space-y-1 py-2">
          <p className={cn("text-xs font-semibold", agentMentionColor(message.sender, handles))}>@{message.sender}</p>
          {message.text && <PlainText text={message.text} />}
          <ul aria-label="Recipients" className="flex flex-wrap gap-x-3 text-[11px] text-muted-foreground">
            {message.recipients.map(({ handle, state }) => (
              <li key={handle} className="inline-flex items-center gap-1">
                {state === "received" && <Check aria-hidden="true" className="size-3" />}
                @{handle} {state === "received" ? "received" : "sending"}
              </li>
            ))}
          </ul>
        </li>
      ))}
      {view.finalResult && (
        <li className="space-y-1 py-2">
          <p className={cn("text-xs font-semibold", agentMentionColor(view.finalResult.handle, handles))}>
            @{view.finalResult.handle} · final result
          </p>
          <PlainText text={view.finalResult.text} />
        </li>
      )}
    </ol>
  );
}

function TransportDetails({ view }: { view: TeamView }) {
  return (
    <details className="rounded-md border border-border/60 px-2 py-1.5 text-xs">
      <summary className="cursor-pointer font-medium">Transport details</summary>
      <div className="mt-2 space-y-3">
        <section aria-label="Deliveries">
          <h3 className="mb-1 font-medium">Deliveries · A2A over SLIM</h3>
          <ul className="space-y-0.5 text-muted-foreground">
            {links(view).map(({ sender, recipient, state }) => (
              <li key={`${sender}-${recipient}`}>@{sender} → @{recipient} · {state === "received" ? "Received" : "Sending"}</li>
            ))}
          </ul>
        </section>
        <section aria-label="Tasks">
          <h3 className="mb-1 font-medium">Tasks · Substrate broker</h3>
          <ul className="space-y-0.5 text-muted-foreground">
            {view.teammates.map(member => (
              <li key={member.handle}>
                @{member.handle} · {STATUS_TEXT[member.status]}
                {member.actorCreated !== undefined && ` · actor ${member.actorCreated ? "created" : "reused"}`}
              </li>
            ))}
          </ul>
        </section>
      </div>
    </details>
  );
}

/**
 * One team run, shown in the chat's Workspace sidebar. It is a region, not a
 * dialog: the conversation and composer stay usable while it is open.
 */
export function TeamRoom({ activity, load, onClose }: {
  activity: SlimTeamActivitySummary;
  load: (turnId: string, signal: AbortSignal) => Promise<SlimTeamActivityDetails>;
  onClose: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [receipt, setReceipt] = useState<SlimTeamActivityDetails>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const live = Boolean(activity.live);

  // Move focus to the room it opened, so keyboard and screen reader users land in it.
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, [activity.turnId]);

  useEffect(() => {
    if (live) return;
    const controller = new AbortController();
    load(activity.turnId, controller.signal)
      .then(result => { if (!controller.signal.aborted) setReceipt(result); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [activity.turnId, attempt, live, load]);

  const onKeyDown = useCallback((event: React.KeyboardEvent) => {
    if (event.key === "Escape") { event.preventDefault(); onClose(); }
  }, [onClose]);

  const view = live || receipt ? buildTeamView(activity, receipt) : undefined;
  const handles = view?.teammates.map(member => member.handle) ?? [];

  return (
    <section id={TEAM_ROOM_ID} aria-labelledby="team-room-title" onKeyDown={onKeyDown} className="space-y-4">
      <header className="flex items-start gap-1.5">
        <button type="button" onClick={onClose} aria-label="Close team room" title="Back to agents"
          className="-ml-1 rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
          <ArrowLeft aria-hidden="true" className="size-4" />
        </button>
        <div className="min-w-0">
          <h2 ref={heading} id="team-room-title" tabIndex={-1} className="text-sm font-semibold focus:outline-none">Team room</h2>
          {view && <p className="text-xs text-muted-foreground">{progressText(view)}</p>}
        </div>
      </header>
      <div className="space-y-4">
        {view ? (
          <>
            <TeamGraph view={view} size="full" />
            {view.counts.didNotFinish > 0 && (
              <p className="text-xs text-muted-foreground">
                {view.counts.didNotFinish} {view.counts.didNotFinish === 1 ? "teammate" : "teammates"} didn&apos;t finish
              </p>
            )}
            <Members view={view} handles={handles} />
            {!view.hasTimeline && <p className="text-xs text-muted-foreground">Timing isn&apos;t available for this run.</p>}
            <Thread view={view} handles={handles} />
            <TransportDetails view={view} />
          </>
        ) : failed ? (
          <div className="space-y-2 text-sm">
            <p>Couldn&apos;t load team activity.</p>
            <button type="button" onClick={() => { setFailed(false); setAttempt(value => value + 1); }}
              className="rounded-md border border-border px-2 py-1 text-xs font-medium hover:bg-muted">Retry</button>
          </div>
        ) : <p className="text-sm text-muted-foreground">Loading team activity…</p>}
      </div>
    </section>
  );
}

/**
 * On narrow screens the sidebar is a short strip below the chat, so the room
 * covers the screen instead. It is modal there: nothing else is visible.
 */
export function TeamRoomSheet(props: Parameters<typeof TeamRoom>[0]) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    if (!element || element.open) return;
    element.showModal();
    // showModal() focuses the first button; start on the room's heading, as in the sidebar.
    element.querySelector<HTMLElement>("#team-room-title")?.focus({ preventScroll: true });
  }, []);
  return (
    <dialog ref={dialog} aria-labelledby="team-room-title"
      onCancel={event => { event.preventDefault(); props.onClose(); }}
      className="fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none overflow-y-auto overscroll-contain bg-background p-4 text-foreground backdrop:bg-background">
      <TeamRoom {...props} />
    </dialog>
  );
}
