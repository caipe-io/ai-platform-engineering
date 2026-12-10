import {
  SLIM_TEAM_ROLES,
  type SlimTeamActivityDetails,
  type SlimTeamActivitySummary,
  type SlimTeamProgressEvent,
  type SlimTeamRole,
} from "@/lib/chat-coordination";

export type TeamMemberStatus = "queued" | "working" | "finished" | "didNotFinish";
export type RecipientState = "sending" | "received";

export interface TeamMember {
  handle: string;
  role?: SlimTeamRole;
  slot: number;
  status: TeamMemberStatus;
  action?: string;
  actorCreated?: boolean;
}

export interface TeamMessage {
  id: string;
  sender: string;
  text?: string;
  gist?: string;
  recipients: { handle: string; state: RecipientState }[];
  order?: number;
}

export interface TeamTask {
  handle: string;
  status: TeamMemberStatus;
}

export interface TeamView {
  state: "working" | "finished";
  teammates: TeamMember[];
  messages: TeamMessage[];
  tasks: TeamTask[];
  finalResult?: { handle: string; text: string };
  counts: { total: number; finished: number; didNotFinish: number; messages: number; deliveries: number };
  hasTimeline: boolean;
}

const ROLE_ACTIONS: Record<SlimTeamRole, string> = {
  summarizer: "Drafting a summary",
  reviewer: "Reviewing the brief",
  risk: "Checking risks",
  actions: "Listing next steps",
  evidence: "Checking evidence",
  editor: "Combining teammate outputs",
};
const FAN_IN_ROLE: SlimTeamRole = "editor";
const GIST_LIMIT = 120;
const STATUS_RANK: Record<TeamMemberStatus, number> = { queued: 0, working: 1, finished: 2, didNotFinish: 2 };

/** First non-empty line, without leading Markdown markers, capped for one-line display. */
export function gistOf(text?: string): string | undefined {
  const line = text?.split("\n").map(part => part.replace(/^[\s#>*-]+/, "").trim()).find(Boolean);
  if (!line) return undefined;
  return line.length > GIST_LIMIT ? `${line.slice(0, GIST_LIMIT - 1).trimEnd()}…` : line;
}

function assignSlots<T extends { role?: SlimTeamRole }>(members: T[]): (T & { slot: number })[] {
  let next = SLIM_TEAM_ROLES.length;
  return members.map(member => {
    const known = member.role ? SLIM_TEAM_ROLES.indexOf(member.role) : -1;
    return { ...member, slot: known >= 0 ? known : next++ };
  });
}

interface Roster { role?: SlimTeamRole; handle: string; actorCreated?: boolean }

function fromEvents(roster: Roster[], events: SlimTeamProgressEvent[], outputs: Partial<Record<SlimTeamRole, string>>) {
  const handles = new Map(roster.flatMap(({ role, handle }) => role ? [[role, handle] as const] : []));
  const status = new Map<string, TeamMemberStatus>(roster.map(({ handle }) => [handle, "queued"]));
  const messages = new Map<string, TeamMessage>();
  events.forEach((event, index) => {
    const handle = handles.get(event.role);
    if (!handle) return;
    if (!("recipient" in event)) {
      const nextStatus: TeamMemberStatus = event.type === "started" ? "working" : "finished";
      if (STATUS_RANK[nextStatus] > STATUS_RANK[status.get(handle) ?? "queued"]) status.set(handle, nextStatus);
      return;
    }
    const recipient = handles.get(event.recipient);
    if (!recipient) return;
    // The team worker publishes one message per sender in each of its two exchanges.
    const id = `${event.role}:to:${event.recipient === FAN_IN_ROLE ? "editor" : "peers"}`;
    let message = messages.get(id);
    if (!message) {
      const text = outputs[event.role];
      message = { id, sender: handle, text, gist: gistOf(text), recipients: [], order: index };
      messages.set(id, message);
    }
    const state: RecipientState = event.type === "handoff" ? "received" : "sending";
    const existing = message.recipients.find(entry => entry.handle === recipient);
    if (!existing) message.recipients.push({ handle: recipient, state });
    else if (state === "received") existing.state = "received";
  });
  return { status, messages: [...messages.values()] };
}

function legacyMessages(details: SlimTeamActivityDetails): TeamMessage[] {
  return details.contributions.flatMap(({ handle, result }) => {
    const recipients = details.contributions
      .filter(peer => peer.receivedFrom.includes(handle))
      .map(peer => ({ handle: peer.handle, state: "received" as const }));
    return recipients.length ? [{ id: `${handle}:legacy`, sender: handle, text: result, gist: gistOf(result), recipients }] : [];
  });
}

function actionFor(member: Roster, status: TeamMemberStatus, messages: TeamMessage[]): string | undefined {
  if (status === "working") {
    const waitingOn = new Set(messages.filter(message =>
      message.recipients.some(entry => entry.handle === member.handle && entry.state === "sending")).map(message => message.sender));
    if (waitingOn.size) return `Waiting on ${waitingOn.size} ${waitingOn.size === 1 ? "teammate" : "teammates"}`;
    return member.role ? ROLE_ACTIONS[member.role] : "Working";
  }
  return undefined;
}

/** The single derivation every team view reads: live progress and saved receipts produce the same shape. */
export function buildTeamView(activity: SlimTeamActivitySummary, receipt?: SlimTeamActivityDetails): TeamView {
  const { live, participantCount, deliveries } = activity;
  let roster: Roster[];
  let status: Map<string, TeamMemberStatus>;
  let messages: TeamMessage[];
  let finalText: string | undefined;
  let hasTimeline: boolean;

  if (live) {
    roster = live.teammates;
    ({ status, messages } = fromEvents(roster, live.events, live.outputs ?? {}));
    finalText = status.get(handleFor(roster, FAN_IN_ROLE) ?? "") === "finished" ? live.outputs?.[FAN_IN_ROLE] : undefined;
    hasTimeline = true;
  } else if (receipt) {
    roster = receipt.contributions.map(({ handle, role, actorCreated }) => ({ handle, role, actorCreated }));
    const outputs: Partial<Record<SlimTeamRole, string>> = {};
    for (const { role, result } of receipt.contributions) if (role) outputs[role] = result;
    hasTimeline = Boolean(receipt.events?.length) && receipt.contributions.every(({ role }) => role);
    messages = hasTimeline ? fromEvents(roster, receipt.events!, outputs).messages : legacyMessages(receipt);
    // A contribution exists only for a teammate that returned a result.
    status = new Map(roster.map(({ handle }) => [handle, "finished"]));
    finalText = receipt.contributions.find(({ role }) => role === FAN_IN_ROLE)?.result;
  } else {
    roster = [];
    status = new Map();
    messages = [];
    hasTimeline = false;
  }

  const teammates = assignSlots(roster).map(member => {
    const memberStatus = status.get(member.handle) ?? "queued";
    return {
      handle: member.handle,
      role: member.role,
      slot: member.slot,
      status: memberStatus,
      action: live ? actionFor(member, memberStatus, messages) : undefined,
      actorCreated: member.actorCreated,
    };
  });
  const finished = live ? teammates.filter(member => member.status === "finished").length
    : receipt ? teammates.length : participantCount;
  const total = Math.max(participantCount, teammates.length);
  const fanIn = handleFor(roster, FAN_IN_ROLE);
  return {
    state: live ? "working" : "finished",
    teammates,
    messages,
    tasks: teammates.map(({ handle, status: memberStatus }) => ({ handle, status: memberStatus })),
    finalResult: finalText && fanIn ? { handle: fanIn, text: finalText } : undefined,
    counts: {
      total,
      finished,
      didNotFinish: live ? 0 : Math.max(0, total - finished),
      messages: receipt || live ? messages.length : deliveries,
      deliveries: receipt || live
        ? messages.reduce((sum, message) => sum + message.recipients.filter(entry => entry.state === "received").length, 0)
        : deliveries,
    },
    hasTimeline,
  };
}

function handleFor(roster: Roster[], role: SlimTeamRole) {
  return roster.find(member => member.role === role)?.handle;
}

/** The newest messages that carry content, newest last. */
export function latestGists(view: TeamView, limit = 3): TeamMessage[] {
  return view.messages.filter(message => message.gist).slice(-limit);
}

/** Unique sender → recipient pairs with the strongest state seen. */
export function links(view: TeamView): { sender: string; recipient: string; state: RecipientState }[] {
  const pairs = new Map<string, { sender: string; recipient: string; state: RecipientState }>();
  for (const message of view.messages) {
    for (const { handle, state } of message.recipients) {
      const key = `${message.sender}→${handle}`;
      const existing = pairs.get(key);
      if (!existing) pairs.set(key, { sender: message.sender, recipient: handle, state });
      else if (state === "received") existing.state = "received";
    }
  }
  return [...pairs.values()];
}

export function progressText(view: TeamView): string {
  const { total, finished, didNotFinish } = view.counts;
  if (didNotFinish) return `${finished} of ${total} done, ${didNotFinish} didn't finish`;
  return `${finished} of ${total} teammates finished`;
}
