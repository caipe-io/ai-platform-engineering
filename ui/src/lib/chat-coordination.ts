import type { Participant } from "@/types/mongodb";

/** Chat membership grants no agent, tool or credential permissions. */
export interface ChatCoordinationAgent {
  agent_id: string;
  handle: string;
  name: string;
  added_at: string;
  added_by: string;
}

export interface ChatDirectoryMatch {
  id: string;
  name: string;
  skill: string;
}

export interface ChatDirectoryAgent {
  id: string;
  name: string;
  skills: string[];
  /** Set when the agent is a SLIM teammate: what runs it. */
  runtime?: SlimTeamRuntime;
}

export const MAX_COORDINATION_AGENTS = 8;
export const AGENT_HANDLE_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;
/** Reserved mention: a message that starts with `@team` runs the chat's SLIM team. */
export const TEAM_MENTION = "team";
/** Mentions that address the chat itself, never a joined agent. */
export const RESERVED_HANDLES: ReadonlySet<string> = new Set(["primary", TEAM_MENTION]);

export function conversationHasAgent(
  conversation: { participants: Participant[]; coordination_agents?: ChatCoordinationAgent[] },
  agentId: unknown,
): boolean {
  return typeof agentId === "string" && (
    conversation.participants.some((participant) => participant.type === "agent" && participant.id === agentId) ||
    (conversation.coordination_agents ?? []).some((agent) => agent.agent_id === agentId)
  );
}

export function suggestedAgentHandle(name: string): string {
  const handle = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
  return AGENT_HANDLE_PATTERN.test(handle) && !RESERVED_HANDLES.has(handle) ? handle : "helper";
}

export interface AgentMentionToken { handle: string; start: number; end: number; }

/** Whitespace-delimited mentions exclude email addresses and partial handles. */
export function agentMentionTokens(input: string): AgentMentionToken[] {
  return Array.from(input.matchAll(/(?:^|\s)@([a-z][a-z0-9-]{1,31})(?=\s|$)/g), match => ({
    handle: match[1], start: match.index! + match[0].indexOf("@"), end: match.index! + match[0].length,
  }));
}

/** Only the consecutive leading mentions address recipients; body references do not. */
export function leadingAgentMentions(input: string): { handles: string[]; end: number } {
  const handles: string[] = [];
  let end = 0;
  for (const token of agentMentionTokens(input)) {
    if (input.slice(end, token.start).trim()) break;
    if (!handles.includes(token.handle)) handles.push(token.handle);
    end = token.end;
  }
  while (/\s/.test(input[end] ?? "") && end < input.length) end++;
  return { handles, end };
}

export function leadingAgentMention(input: string): string | null {
  return leadingAgentMentions(input).handles[0] ?? null;
}

/** Locate the token at the caret so a second mention never replaces the first. */
export function agentMentionQuery(input: string, caret: number): { start: number; filter: string } | null {
  const match = input.slice(0, caret).match(/(?:^|\s)@([a-z0-9-]*)$/i);
  return match ? { start: caret - match[1].length - 1, filter: match[1] } : null;
}

/** Every subscriber and the delivery worker write the same handoff answer. */
export function handoffAssistantMessageId(turnId: string | undefined): string | undefined {
  return turnId && /^handoff-[a-f0-9]{64}$/.test(turnId) ? `${turnId}-assistant` : undefined;
}

/** One answer identity across the initiating tab, recovery subscribers and saves. */
export function participantAssistantMessageId(turnId: string | undefined, agentId?: string): string | undefined {
  return handoffAssistantMessageId(turnId) ?? (turnId ? `reply-${agentId ? `${agentId}-` : ""}${turnId}-assistant` : undefined);
}

/** Render old duplicate subscriber rows once without deleting stored history. */
export function deduplicateParticipantReplies<T extends { id: string; role: string; agentId?: string; turnId?: string; isFinal?: boolean; turnStatus?: string; content: string }>(messages: T[]): T[] {
  const result: T[] = [], positions = new Map<string, number>();
  for (const message of messages) {
    const key = message.role === "assistant" && message.agentId && message.turnId ? `${message.agentId}:${message.turnId}` : message.id;
    const index = positions.get(key);
    if (index === undefined) { positions.set(key, result.length); result.push(message); }
    else if ((!result[index].isFinal && message.isFinal) || (message.turnStatus === "done" && result[index].turnStatus !== "done") || (result[index].isFinal === message.isFinal && message.content.length > result[index].content.length)) result[index] = message;
  }
  return result;
}

export const SLIM_TEAM_ROLES = ["summarizer", "reviewer", "risk", "actions", "evidence", "editor"] as const;
export type SlimTeamRole = typeof SLIM_TEAM_ROLES[number];

/** Round 2 is the analysts' reply round; round 1 events carry no `round`. */
export type SlimTeamProgressEvent =
  | { type: "started" | "finished"; role: SlimTeamRole; round?: 2 }
  | { type: "sending" | "handoff"; role: SlimTeamRole; recipient: SlimTeamRole; round?: 2 };

/** CLI agents a sandbox teammate may run. */
export const SANDBOX_TOOLS = ["claude-code", "codex"] as const;
export type SandboxTool = typeof SANDBOX_TOOLS[number];
/** What plays a SLIM teammate's role. */
export type SlimTeamRuntime = "actor" | SandboxTool;

export const SLIM_TEAM_RUNTIME_LABELS: Record<SlimTeamRuntime, string> = {
  actor: "Actor runtime",
  "claude-code": "Claude Code sandbox",
  codex: "Codex sandbox",
};

/** Why a sandbox teammate sat out after the turn started. */
export const SANDBOX_SIT_OUT_REASONS = ["SANDBOX_TIMED_OUT", "SANDBOX_FAILED", "SANDBOX_NO_ANSWER"] as const;
export type SandboxSitOutReason = typeof SANDBOX_SIT_OUT_REASONS[number];

/** Admission and sit-out reason codes shown in the Team Room; never message text. */
export type SlimTeamUnavailableReason =
  | "DENY_NOT_PERMITTED" | "DENY_NOT_PARTICIPANT" | "DENY_NOT_APPROVED" | "DENY_NO_IDENTITY" | "DENY_RECORD_CHANGED"
  | "DENY_SANDBOX_DISABLED" | SandboxSitOutReason;

export interface SlimTeamUnavailable {
  handle: string;
  role: SlimTeamRole;
  reason: SlimTeamUnavailableReason;
}

export interface SlimTeamLiveActivity {
  teammates: { role: SlimTeamRole; handle: string; runtime?: SlimTeamRuntime }[];
  events: SlimTeamProgressEvent[];
  outputs?: Partial<Record<SlimTeamRole, string>>;
  replies?: Partial<Record<SlimTeamRole, string>>;
  unavailable?: SlimTeamUnavailable[];
}

export interface SlimTeamActivitySummary {
  turnId: string;
  participantCount: number;
  deliveries: number;
  live?: SlimTeamLiveActivity;
}

export interface SlimTeamContribution {
  handle: string;
  role?: SlimTeamRole;
  runtime?: SlimTeamRuntime;
  result: string;
  actorCreated: boolean;
  receivedFrom: string[];
}

export interface SlimTeamActivityDetails {
  contributions: SlimTeamContribution[];
  events?: SlimTeamProgressEvent[];
  replies?: Partial<Record<SlimTeamRole, string>>;
  unavailable?: SlimTeamUnavailable[];
}
