"use client";

import { Users } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { agentMentionColor } from "@/lib/agent-mention-colors";
import type { SlimTeamActivitySummary } from "@/lib/chat-coordination";
import { buildTeamView, latestGists, progressText, type TeamView } from "@/lib/coordination/team-view";
import { cn } from "@/lib/utils";
import { TeamGraph } from "./TeamGraph";

export const TEAM_ROOM_ID = "team-room";
const ANNOUNCE_DELAY_MS = 5000;

/** One polite announcement at most every five seconds, plus one when the run finishes. */
function useDebouncedAnnouncement(view: TeamView) {
  const [message, setMessage] = useState("");
  const text = progressText(view);
  const wasLive = useRef(view.state === "working");
  useEffect(() => {
    if (view.state === "finished") {
      if (!wasLive.current) return;
      wasLive.current = false;
      const timer = setTimeout(() => setMessage(`Team finished. ${text}.`), 0);
      return () => clearTimeout(timer);
    }
    wasLive.current = true;
    const timer = setTimeout(() => setMessage(text), ANNOUNCE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [text, view.state]);
  return message;
}

function Ticker({ view }: { view: TeamView }) {
  const handles = view.teammates.map(member => member.handle);
  const rows = latestGists(view, 3);
  return (
    // Fixed height so new rows never push the conversation around.
    <ul aria-label="Latest teammate messages" className="min-h-[3.75rem] space-y-0.5 text-xs">
      {rows.length ? rows.map(message => (
        <li key={message.id} className="flex min-w-0 gap-1.5 truncate">
          <span className={cn("shrink-0 font-medium", agentMentionColor(message.sender, handles))}>@{message.sender}</span>
          <span aria-hidden="true" className="shrink-0 text-muted-foreground">→</span>
          <span className="sr-only">to</span>
          <span className="shrink-0 text-muted-foreground">{message.recipients.map(entry => `@${entry.handle}`).join(", ")}</span>
          <span aria-hidden="true" className="shrink-0 text-muted-foreground">·</span>
          <span className="truncate">{message.gist}</span>
        </li>
      )) : <li className="text-muted-foreground">No teammate messages yet</li>}
    </ul>
  );
}

export function TeamCard({ activity, roomOpen, onOpenRoom }: {
  activity: SlimTeamActivitySummary;
  roomOpen: boolean;
  onOpenRoom: (turnId: string, opener: HTMLButtonElement) => void;
}) {
  const view = buildTeamView(activity);
  const announcement = useDebouncedAnnouncement(view);
  const live = view.state === "working";
  const openRoom = (
    <button type="button" aria-expanded={roomOpen} aria-controls={TEAM_ROOM_ID}
      onClick={event => onOpenRoom(activity.turnId, event.currentTarget)}
      className="shrink-0 rounded-md px-2 py-1 text-xs font-medium text-primary hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring">
      Open room
    </button>
  );

  return (
    <section aria-label="Team activity" className="mx-3 my-2 min-w-0 rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
      <span role="status" className="sr-only">{announcement}</span>
      {live ? (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <p className="flex min-w-0 items-center gap-1.5 text-xs">
              <Users aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="font-medium">Team is working</span>
              <span className="text-muted-foreground">· {progressText(view)}</span>
            </p>
            {openRoom}
          </div>
          <div className="grid gap-2 sm:grid-cols-[minmax(0,15rem)_minmax(0,1fr)] sm:items-center">
            <TeamGraph view={view} size="compact" />
            <Ticker view={view} />
          </div>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-2">
          <p className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <Users aria-hidden="true" className="size-3.5 shrink-0" />
            <span>
              {view.counts.total} teammates · {view.counts.deliveries} {view.counts.deliveries === 1 ? "message" : "messages"}
            </span>
          </p>
          {openRoom}
        </div>
      )}
    </section>
  );
}
