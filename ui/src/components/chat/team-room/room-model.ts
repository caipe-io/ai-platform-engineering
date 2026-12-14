import {
  SLIM_TEAM_ROLES, type SlimTeamProgressEvent, type SlimTeamRole, type SlimTeamRuntime, type SlimTeamUnavailable,
  type SlimTeamUnavailableReason,
} from "@/lib/chat-coordination";

/** What the Team Room knows about one turn, live or replayed. */
export interface RoomInput {
  teammates: { role: SlimTeamRole; handle: string; runtime?: SlimTeamRuntime }[];
  events: SlimTeamProgressEvent[];
  outputs?: Partial<Record<SlimTeamRole, string>>;
  replies?: Partial<Record<SlimTeamRole, string>>;
  unavailable?: SlimTeamUnavailable[];
  live: boolean;
}

export type RoomNodeState = "waiting" | "working" | "done" | "unavailable";
export type RoomRound = 1 | 2;

export interface RoomNode {
  role: SlimTeamRole;
  handle: string;
  state: RoomNodeState;
  replied: boolean;
  reason?: SlimTeamUnavailableReason;
  runtime?: SlimTeamRuntime;
}

export interface RoomEdge {
  id: string;
  from: SlimTeamRole;
  to: SlimTeamRole;
  round: RoomRound;
  delivered: boolean;
}

export type RoomItem =
  | { kind: "notice"; id: string; text: string }
  | { kind: "message"; id: string; role: SlimTeamRole; handle: string; round: RoomRound; recipients: string[]; text?: string; edgeIds: string[];
      runtime?: SlimTeamRuntime }
  | { kind: "handoff"; id: string; role: SlimTeamRole; handle: string; round: RoomRound; recipients: string[]; edgeIds: string[] };

export interface RoomModel {
  nodes: RoomNode[];
  edges: RoomEdge[];
  items: RoomItem[];
  /** Teammate text is hidden because a teammate in this turn lost Use permission. */
  textWithheld: boolean;
}

export const ROOM_REASON_TEXT: Record<SlimTeamUnavailableReason, string> = {
  DENY_NOT_PERMITTED: "you can't use this agent",
  DENY_NOT_PARTICIPANT: "it isn't in this chat",
  DENY_NOT_APPROVED: "its Directory record isn't approved",
  DENY_NO_IDENTITY: "its identity wasn't recognised",
  DENY_RECORD_CHANGED: "its approved record changed",
  DENY_SANDBOX_DISABLED: "sandbox teammates are turned off",
  SANDBOX_TIMED_OUT: "it timed out",
  SANDBOX_FAILED: "it couldn't be reached or refused the task",
  SANDBOX_NO_ANSWER: "it gave no answer",
};

export const edgeId = (from: SlimTeamRole, to: SlimTeamRole, round: RoomRound) => `${from}>${to}:${round}`;

export function buildRoomModel(input: RoomInput): RoomModel {
  const order = (role: SlimTeamRole) => SLIM_TEAM_ROLES.indexOf(role);
  const handles = new Map<SlimTeamRole, string>();
  for (const { role, handle } of [...input.teammates, ...(input.unavailable ?? [])]) handles.set(role, handle);
  const handleOf = (role: SlimTeamRole) => handles.get(role) ?? role;
  const runtimes = new Map(input.teammates.flatMap(({ role, runtime }) => runtime ? [[role, runtime] as const] : []));
  const reasons = new Map((input.unavailable ?? []).map(entry => [entry.role, entry.reason]));

  const state = new Map<SlimTeamRole, RoomNodeState>();
  const replied = new Set<SlimTeamRole>();
  const edges = new Map<string, RoomEdge>();
  const items: RoomItem[] = (input.unavailable ?? []).map(entry => ({
    kind: "notice", id: `unavailable:${entry.role}`,
    text: `@${entry.handle} sat out: ${ROOM_REASON_TEXT[entry.reason]}.`,
  }));
  const handoffs = new Map<string, Extract<RoomItem, { kind: "handoff" }>>();
  let replyRoundAnnounced = false;

  for (const event of input.events) {
    const round: RoomRound = event.round === 2 ? 2 : 1;
    if (round === 2 && !replyRoundAnnounced) {
      replyRoundAnnounced = true;
      items.push({ kind: "notice", id: "reply-round", text: "Analysts are reading each other's notes and replying." });
    }
    if (event.type === "started") {
      state.set(event.role, "working");
    } else if (event.type === "finished") {
      state.set(event.role, "done");
      if (round === 2) replied.add(event.role);
      const text = round === 2 ? input.replies?.[event.role] : input.outputs?.[event.role];
      items.push({
        kind: "message", id: `message:${event.role}:${round}`, role: event.role, handle: handleOf(event.role),
        round, recipients: [], edgeIds: [], ...(text !== undefined && { text }),
        ...(runtimes.has(event.role) && { runtime: runtimes.get(event.role) }),
      });
    } else if (event.type === "sending" || event.type === "handoff") {
      const id = edgeId(event.role, event.recipient, round);
      const delivered = event.type === "handoff" || edges.get(id)?.delivered === true;
      edges.set(id, { id, from: event.role, to: event.recipient, round, delivered });
      if (event.type === "handoff") {
        const key = `${event.role}:${round}`;
        let item = handoffs.get(key);
        if (!item) {
          item = { kind: "handoff", id: `handoff:${key}`, role: event.role, handle: handleOf(event.role), round, recipients: [], edgeIds: [] };
          handoffs.set(key, item);
          items.push(item);
        }
        item.recipients.push(handleOf(event.recipient));
        item.edgeIds.push(id);
      }
    }
  }

  // A message goes to whoever its sender delivered to in the same round; the editor answers the primary.
  for (const item of items) {
    if (item.kind !== "message") continue;
    const outgoing = [...edges.values()].filter(edge => edge.from === item.role && edge.round === item.round);
    item.edgeIds = outgoing.map(edge => edge.id);
    item.recipients = outgoing.length ? outgoing.map(edge => handleOf(edge.to)) : item.role === "editor" ? ["primary"] : [];
  }

  const roles = [...new Set([...input.teammates.map(({ role }) => role), ...reasons.keys()])].sort((a, b) => order(a) - order(b));
  const nodes: RoomNode[] = roles.map(role => ({
    role, handle: handleOf(role), replied: replied.has(role),
    state: reasons.has(role) ? "unavailable" : state.get(role) ?? (input.live ? "waiting" : "done"),
    ...(reasons.has(role) && { reason: reasons.get(role) }),
    ...(runtimes.has(role) && { runtime: runtimes.get(role) }),
  }));
  const textWithheld = !input.outputs && items.some(item => item.kind === "message");
  return { nodes, edges: [...edges.values()], items, textWithheld };
}

export type RoomFilter = "all" | "messages" | "handoffs" | "notices";

export function filterRoomItems(items: RoomItem[], filter: RoomFilter): RoomItem[] {
  if (filter === "all") return items;
  const kind = filter === "messages" ? "message" : filter === "handoffs" ? "handoff" : "notice";
  return items.filter(item => item.kind === kind);
}

export interface RoomPoint {
  x: number;
  y: number;
  /** Room for the node's label: the gap to its neighbours, so labels never overlap. */
  labelWidth: number;
}

/** Layered layout: summarizer on top, analysts in the middle, editor at the bottom. */
export function layoutRoom(nodes: RoomNode[], width: number): { points: Map<SlimTeamRole, RoomPoint>; height: number } {
  const rows = [
    nodes.filter(node => node.role === "summarizer"),
    nodes.filter(node => node.role !== "summarizer" && node.role !== "editor"),
    nodes.filter(node => node.role === "editor"),
  ].filter(row => row.length);
  const rowGap = 74;
  const points = new Map<SlimTeamRole, RoomPoint>();
  rows.forEach((row, rowIndex) => row.forEach((node, index) => points.set(node.role, {
    x: Math.round((width * (index + 1)) / (row.length + 1)),
    y: 34 + rowIndex * rowGap,
    labelWidth: Math.floor(width / (row.length + 1)) - 8,
  })));
  return { points, height: 34 * 2 + Math.max(0, rows.length - 1) * rowGap };
}
