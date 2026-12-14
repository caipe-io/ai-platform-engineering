"use client";

import { Button } from "@/components/ui/button";
import type { ChatCoordination } from "@/hooks/use-chat-coordination";
import { SLIM_TEAM_RUNTIME_LABELS, type SlimTeamActivityDetails, type SlimTeamActivitySummary, type SlimTeamRole } from "@/lib/chat-coordination";
import { cn } from "@/lib/utils";
import { ArrowRight, Users, X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  buildRoomModel, filterRoomItems, layoutRoom, type RoomEdge, type RoomFilter, type RoomInput, type RoomItem, type RoomModel, type RoomNode,
} from "./room-model";

const FILTERS: { id: RoomFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "messages", label: "Messages" },
  { id: "handoffs", label: "Handoffs" },
  { id: "notices", label: "Room" },
];
const GRAPH_WIDTH = 320;
const NODE_RADIUS = 18;

type Details = { turnId: string; input?: RoomInput; error?: string };

function detailsInput(details: SlimTeamActivityDetails): RoomInput {
  const teammates = details.contributions.flatMap(({ role, handle, runtime }) => role ? [{ role, handle, ...(runtime && { runtime }) }] : []);
  return {
    teammates, events: details.events ?? [], live: false,
    outputs: Object.fromEntries(details.contributions.flatMap(({ role, result }) => role ? [[role, result]] : [])),
    ...(details.replies && { replies: details.replies }),
    ...(details.unavailable && { unavailable: details.unavailable }),
  };
}

function liveInput(turn: SlimTeamActivitySummary): RoomInput | undefined {
  return turn.live && { ...turn.live, live: true };
}

export function TeamRoom({ coordination, onClose }: { coordination: ChatCoordination; onClose: () => void }) {
  const turns = useMemo(() => coordination.slimActivity ?? [], [coordination.slimActivity]);
  const [chosen, setChosen] = useState<string>();
  const turnId = chosen && turns.some(turn => turn.turnId === chosen) ? chosen : turns[0]?.turnId;
  const turn = turns.find(candidate => candidate.turnId === turnId);
  const [details, setDetails] = useState<Details>();
  const loadDetails = coordination.loadSlimActivity;

  const finishedTurnId = turn && !turn.live ? turn.turnId : undefined;
  const loadedTurnId = details?.turnId;
  useEffect(() => {
    // Polling replaces the turn list every few seconds; load a finished turn once.
    if (!finishedTurnId || !loadDetails || loadedTurnId === finishedTurnId) return;
    const controller = new AbortController();
    loadDetails(finishedTurnId, controller.signal)
      .then(result => setDetails({ turnId: finishedTurnId, input: detailsInput(result) }))
      .catch(error => {
        if (!controller.signal.aborted) {
          setDetails({ turnId: finishedTurnId, error: error instanceof Error ? error.message : "This turn couldn't be loaded." });
        }
      });
    return () => controller.abort();
  }, [finishedTurnId, loadDetails, loadedTurnId]);

  const input = turn && (liveInput(turn) ?? (details?.turnId === turn.turnId ? details.input : undefined));
  const model = useMemo(() => input && buildRoomModel(input), [input]);
  const [filter, setFilter] = useState<RoomFilter>("all");
  const [selected, setSelected] = useState<string>();
  const selectedItem = model?.items.find(item => item.id === selected);
  const highlighted = new Set(selectedItem && selectedItem.kind !== "notice" ? selectedItem.edgeIds : []);
  const announcement = useAnnouncement(turn?.live ? model?.items.length ?? 0 : 0, turn?.turnId);
  const headingId = useId();

  return (
    <section aria-labelledby={headingId} className="flex h-full min-h-0 flex-col bg-background">
      <header className="flex items-center gap-2 border-b px-3 py-2">
        <Users className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
        <h2 id={headingId} className="text-sm font-medium">Team room</h2>
        {turn?.live && (
          <span className="rounded-md bg-emerald-500/10 px-1.5 py-0.5 text-xs text-emerald-700 dark:text-emerald-300">Live</span>
        )}
        <div className="ml-auto flex items-center gap-1">
          {turns.length > 1 && (
            <label className="flex items-center gap-1 text-xs text-muted-foreground">
              <span className="sr-only">Team turn</span>
              <select
                value={turnId}
                onChange={event => { setChosen(event.target.value); setSelected(undefined); }}
                className="h-8 rounded-md border bg-background px-2 text-xs"
              >
                {turns.map((candidate, index) => (
                  <option key={candidate.turnId} value={candidate.turnId}>
                    {index === 0 ? "Latest turn" : `Turn ${turns.length - index}`} · {candidate.participantCount} teammates
                  </option>
                ))}
              </select>
            </label>
          )}
          <Button variant="ghost" size="icon" className="h-8 w-8" onClick={onClose} aria-label="Close team room">
            <X aria-hidden="true" />
          </Button>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {!turn ? (
          <p className="text-sm text-muted-foreground">Start a message with @team to see your teammates work here.</p>
        ) : details?.turnId === turn.turnId && details.error ? (
          <p className="text-sm text-muted-foreground">{details.error}</p>
        ) : !model ? (
          <p className="text-sm text-muted-foreground">Loading this turn…</p>
        ) : (
          <>
            <RoomGraph model={model} highlighted={highlighted} />
            {model.textWithheld && (
              <p className="mt-2 rounded-md bg-muted px-2 py-1.5 text-xs text-muted-foreground">
                Teammate text is hidden because your access to one of them changed.
              </p>
            )}
            <div role="group" aria-label="Show" className="mt-3 flex flex-wrap gap-1.5">
              {FILTERS.map(option => (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={filter === option.id}
                  onClick={() => setFilter(option.id)}
                  className={cn(
                    "rounded-md border px-2 py-0.5 text-xs text-muted-foreground",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    filter === option.id && "border-primary/40 bg-primary/10 text-foreground",
                  )}
                >
                  {option.label}
                </button>
              ))}
            </div>
            <RoomFeed items={filterRoomItems(model.items, filter)} selected={selected} onSelect={setSelected} />
          </>
        )}
      </div>
      <div role="status" aria-live="polite" className="sr-only">{announcement}</div>
    </section>
  );
}

/** Announces how many items arrived, debounced, for the live turn only. */
function useAnnouncement(count: number, turnId: string | undefined): string {
  const seen = useRef({ turnId, count });
  const [message, setMessage] = useState("");
  useEffect(() => {
    if (seen.current.turnId !== turnId) { seen.current = { turnId, count }; return; }
    const added = count - seen.current.count;
    if (added <= 0) return;
    const timer = setTimeout(() => {
      seen.current = { turnId, count };
      setMessage(`${added} new team room ${added === 1 ? "update" : "updates"}`);
    }, 1000);
    return () => clearTimeout(timer);
  }, [count, turnId]);
  return message;
}

function edgePath(edge: RoomEdge, from: { x: number; y: number }, to: { x: number; y: number }): string {
  if (from.y !== to.y) {
    // Stop at the node's edge so the arrowhead stays visible.
    const dx = to.x - from.x, dy = to.y - from.y, length = Math.hypot(dx, dy) || 1;
    const start = { x: from.x + (dx / length) * NODE_RADIUS, y: from.y + (dy / length) * NODE_RADIUS };
    const end = { x: to.x - (dx / length) * (NODE_RADIUS + 4), y: to.y - (dy / length) * (NODE_RADIUS + 4) };
    return `M${start.x},${start.y} L${end.x},${end.y}`;
  }
  // Replies between analysts arc above (left to right) or below (right to left) the row.
  const bend = from.x < to.x ? -26 : 26;
  const offset = from.x < to.x ? NODE_RADIUS : -NODE_RADIUS;
  return `M${from.x + offset * 0.6},${from.y + bend * 0.4} Q${(from.x + to.x) / 2},${from.y + bend * 1.6} ${to.x - offset},${to.y + bend * 0.4}`;
}

function nodeLabel(node: RoomNode): string {
  const state = node.state === "unavailable" ? "sat out" : node.state;
  return `@${node.handle}, ${node.role}${node.runtime ? `, ${SLIM_TEAM_RUNTIME_LABELS[node.runtime]}` : ""}, ${state}${node.replied ? ", replied" : ""}`;
}

function RoomGraph({ model, highlighted }: { model: RoomModel; highlighted: Set<string> }) {
  const { points, height } = layoutRoom(model.nodes, GRAPH_WIDTH);
  const markerId = useId().replace(/:/g, "");
  const summary = model.nodes.map(nodeLabel).join("; ");
  return (
    <svg role="img" viewBox={`0 0 ${GRAPH_WIDTH} ${height + 14}`} className="w-full max-h-72">
      <title>{`Team: ${summary}`}</title>
      <defs>
        <marker id={markerId} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M0,0 L8,4 L0,8 z" className="fill-muted-foreground" />
        </marker>
      </defs>
      {model.edges.map(edge => {
        const from = points.get(edge.from), to = points.get(edge.to);
        if (!from || !to) return null;
        const on = highlighted.has(edge.id);
        return (
          <path
            key={edge.id}
            d={edgePath(edge, from, to)}
            fill="none"
            markerEnd={`url(#${markerId})`}
            strokeDasharray={edge.delivered ? undefined : "4 3"}
            strokeWidth={on ? 3 : 1.5}
            className={cn(
              edge.round === 2 ? "stroke-violet-500" : "stroke-teal-600 dark:stroke-teal-400",
              !edge.delivered && "stroke-muted-foreground",
              !on && highlighted.size > 0 && "opacity-30",
            )}
          />
        );
      })}
      {model.nodes.map(node => {
        const point = points.get(node.role);
        if (!point) return null;
        return (
          <g key={node.role}>
            <circle
              cx={point.x} cy={point.y} r={NODE_RADIUS}
              strokeWidth={node.state === "working" ? 3 : 1.5}
              strokeDasharray={node.state === "unavailable" ? "3 3" : undefined}
              className={cn(
                node.state === "working" && "fill-primary/10 stroke-primary",
                node.state === "done" && "fill-teal-500/15 stroke-teal-600 dark:stroke-teal-400",
                node.state === "waiting" && "fill-background stroke-border",
                node.state === "unavailable" && "fill-muted stroke-muted-foreground",
              )}
            />
            <text x={point.x} y={point.y + 4} textAnchor="middle" className="fill-foreground text-[11px] font-medium">
              {initials(node.role)}
            </text>
            {/* An HTML label so a long handle ends in an ellipsis inside its own space; the full handle stays in the text. */}
            <foreignObject x={point.x - point.labelWidth / 2} y={point.y + NODE_RADIUS + 2} width={point.labelWidth} height={16}>
              <div title={`@${node.handle}`} className="truncate text-center text-[11px] leading-4 text-muted-foreground">
                @{node.handle}{node.state === "working" ? " · working" : ""}
              </div>
            </foreignObject>
          </g>
        );
      })}
    </svg>
  );
}

const ROLE_INITIALS: Record<SlimTeamRole, string> = {
  summarizer: "S", reviewer: "R", risk: "K", actions: "A", evidence: "V", editor: "E",
};
const initials = (role: SlimTeamRole) => ROLE_INITIALS[role];

function RoomFeed({ items, selected, onSelect }: { items: RoomItem[]; selected?: string; onSelect: (id?: string) => void }) {
  if (!items.length) return <p className="mt-3 text-sm text-muted-foreground">No items of this kind in this turn.</p>;
  return (
    <ol className="mt-3 space-y-1" aria-label="Team room feed">
      {items.map(item => <FeedItem key={item.id} item={item} selected={selected === item.id} onSelect={onSelect} />)}
    </ol>
  );
}

function FeedItem({ item, selected, onSelect }: { item: RoomItem; selected: boolean; onSelect: (id?: string) => void }) {
  const [expanded, setExpanded] = useState(false);
  if (item.kind === "notice") {
    return <li className="rounded-md px-2 py-1.5 text-xs text-muted-foreground">{item.text}</li>;
  }
  const reply = item.round === 2;
  const verb = item.kind === "handoff" ? "delivered to" : reply ? "replied to" : "to";
  const text = item.kind === "message" ? item.text : undefined;
  return (
    <li className={cn("rounded-md border border-transparent", selected && "border-primary/40 bg-primary/5")}>
      <button
        type="button"
        aria-pressed={selected}
        onClick={() => onSelect(selected ? undefined : item.id)}
        className="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span
          aria-hidden="true"
          className={cn(
            "mt-0.5 flex h-5 w-5 flex-none items-center justify-center rounded-full text-[11px] font-medium",
            reply ? "bg-violet-500/15 text-violet-700 dark:text-violet-300" : "bg-teal-500/15 text-teal-700 dark:text-teal-300",
          )}
        >
          {initials(item.role)}
        </span>
        <span className="min-w-0">
          <span className="font-medium text-foreground">@{item.handle}</span>{" "}
          {item.kind === "message" && item.runtime && <span className="text-muted-foreground">({SLIM_TEAM_RUNTIME_LABELS[item.runtime]}){" "}</span>}
          <span className="text-muted-foreground">
            {verb} {item.recipients.length ? item.recipients.map(handle => handle === "primary" ? "primary" : `@${handle}`).join(", ") : "the team"}
          </span>
          {item.kind === "handoff" && <ArrowRight className="ml-1 inline h-3 w-3 text-muted-foreground" aria-hidden="true" />}
          {item.kind === "handoff" && <span className="block text-muted-foreground">Delivered over SLIM</span>}
        </span>
      </button>
      {text && (
        <div className="px-2 pb-2 pl-9 text-xs">
          <p className={cn("whitespace-pre-wrap break-words text-foreground", !expanded && "line-clamp-6")}>{text}</p>
          {text.length > 320 && (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded(value => !value)}
              className="mt-1 text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {expanded ? "Show less" : "Show more"}
            </button>
          )}
        </div>
      )}
    </li>
  );
}
