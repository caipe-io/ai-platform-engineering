"use client";

import "./team.css";
import { useState } from "react";
import { agentMentionColor } from "@/lib/agent-mention-colors";
import { links, type TeamMember, type TeamView } from "@/lib/coordination/team-view";
import { cn } from "@/lib/utils";

const SIZES = {
  compact: { width: 240, height: 112, radius: 9, rx: 96, ry: 40 },
  full: { width: 360, height: 220, radius: 14, rx: 140, ry: 82 },
} as const;
const CENTER_ROLE = "editor";
const RING_SLOTS = 5;

function positions(teammates: TeamMember[], size: keyof typeof SIZES) {
  const { width, height, rx, ry } = SIZES[size];
  const cx = width / 2, cy = height / 2;
  const ring = teammates.filter(member => member.role !== CENTER_ROLE);
  const count = Math.max(RING_SLOTS, ring.length);
  const centerSlot = 5;
  const result = new Map<string, { x: number; y: number }>();
  for (const member of teammates) {
    if (member.role === CENTER_ROLE) { result.set(member.handle, { x: cx, y: cy }); continue; }
    // Slots are stable per role, so a teammate keeps its place as events arrive.
    const index = member.slot > centerSlot ? member.slot - 1 : member.slot;
    const angle = (index / count) * Math.PI * 2 - Math.PI / 2;
    result.set(member.handle, { x: cx + rx * Math.cos(angle), y: cy + ry * Math.sin(angle) });
  }
  return result;
}

export function graphLabel(view: TeamView): string {
  const working = view.teammates.filter(member => member.status === "working").length;
  const parts = [`${view.counts.finished} finished`];
  if (working) parts.push(`${working} working`);
  if (view.counts.didNotFinish) parts.push(`${view.counts.didNotFinish} didn't finish`);
  return `${view.counts.total} teammates: ${parts.join(", ")}. ${view.counts.messages} messages, ${view.counts.deliveries} received.`;
}

function initials(handle: string) {
  return handle.replace(/[^a-z0-9]/gi, "").slice(0, 2).toUpperCase();
}

export function TeamGraph({ view, size }: { view: TeamView; size: "compact" | "full" }) {
  const [paused, setPaused] = useState(false);
  const { width, height, radius } = SIZES[size];
  const at = positions(view.teammates, size);
  const handles = view.teammates.map(member => member.handle);
  const center = { x: width / 2, y: height / 2 };
  const live = view.state === "working";

  return (
    <div className="team-graph relative" data-paused={paused || undefined}>
      <svg viewBox={`0 0 ${width} ${height}`} role="img" className="h-auto w-full max-w-full"
        style={{ maxHeight: size === "compact" ? "7rem" : "14rem" }}>
        <title>{graphLabel(view)}</title>
        <g fill="none" strokeWidth={1.5}>
          {links(view).map(({ sender, recipient, state }) => {
            const from = at.get(sender), to = at.get(recipient);
            if (!from || !to) return null;
            // Bend each link slightly toward the centre so overlapping pairs stay readable.
            const mx = (from.x + to.x) / 2, my = (from.y + to.y) / 2;
            const qx = mx + (center.x - mx) * 0.25, qy = my + (center.y - my) * 0.25;
            return (
              <path key={`${sender}-${recipient}`} d={`M${from.x},${from.y} Q${qx},${qy} ${to.x},${to.y}`}
                data-state={state} data-link={`${sender}:${recipient}`}
                className={cn(agentMentionColor(sender, handles), state === "received" ? "opacity-60" : "opacity-90")}
                stroke="currentColor" />
            );
          })}
        </g>
        {view.teammates.map(member => {
          const point = at.get(member.handle)!;
          return (
            <g key={member.handle} data-handle={member.handle} data-status={member.status}
              className={cn(agentMentionColor(member.handle, handles), member.status === "queued" && "opacity-50")}
              transform={`translate(${point.x},${point.y})`}>
              {member.status === "working" && <circle r={radius} className="team-ring" fill="none" stroke="currentColor" strokeWidth={1.5} />}
              <circle r={radius} className="fill-background" stroke="currentColor"
                strokeWidth={member.status === "working" ? 2.5 : 1.5}
                strokeDasharray={member.status === "queued" ? "2 2" : undefined} />
              <text textAnchor="middle" dominantBaseline="central" fontSize={size === "compact" ? 7 : 8} fontWeight={600}
                fill="currentColor" aria-hidden="true">{initials(member.handle)}</text>
              {member.status === "finished" && (
                <path data-cue="finished" d={`M${radius * 0.45},${-radius * 0.95} l2,2 l4,-4`} stroke="currentColor"
                  strokeWidth={1.5} fill="none" />
              )}
              {member.status === "didNotFinish" && (
                <path data-cue="didNotFinish" d={`M${radius * 0.5},${-radius} l4,4 m0,-4 l-4,4`} stroke="currentColor"
                  strokeWidth={1.5} fill="none" />
              )}
              {size === "full" && (
                <text y={radius + 10} textAnchor="middle" fontSize={9} fill="currentColor" aria-hidden="true">@{member.handle}</text>
              )}
            </g>
          );
        })}
      </svg>
      {live && (
        <button type="button" onClick={() => setPaused(value => !value)}
          className="absolute right-0 top-0 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
          {paused ? "Play" : "Pause"}
        </button>
      )}
    </div>
  );
}
