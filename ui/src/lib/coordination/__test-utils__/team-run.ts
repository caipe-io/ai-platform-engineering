import type { SlimTeamActivityDetails, SlimTeamActivitySummary, SlimTeamProgressEvent, SlimTeamRole } from "@/lib/chat-coordination";

const roles: SlimTeamRole[] = ["summarizer", "reviewer", "risk", "actions", "evidence", "editor"];
export const teammates = roles.map(role => ({ role, handle: role }));
export const outputs: Partial<Record<SlimTeamRole, string>> = {
  summarizer: "## Summary\nThe rollout is safe to continue.",
  reviewer: "Looks consistent with the runbook.",
  risk: "One risk: the canary has no alert.",
  actions: "Add an alert, then widen the canary.",
  evidence: "Dashboards show error rate flat.",
  editor: "Final answer: continue the rollout after adding the canary alert.",
};

const peerExchange: SlimTeamProgressEvent[] = [
  { type: "started", role: "summarizer" },
  { type: "started", role: "reviewer" },
  { type: "started", role: "risk" },
  { type: "started", role: "actions" },
  { type: "sending", role: "summarizer", recipient: "reviewer" },
  { type: "handoff", role: "summarizer", recipient: "reviewer" },
  { type: "sending", role: "risk", recipient: "actions" },
  { type: "handoff", role: "risk", recipient: "actions" },
  { type: "sending", role: "summarizer", recipient: "editor" },
  { type: "handoff", role: "summarizer", recipient: "editor" },
  { type: "finished", role: "summarizer" },
  { type: "sending", role: "reviewer", recipient: "editor" },
  { type: "handoff", role: "reviewer", recipient: "editor" },
  { type: "finished", role: "reviewer" },
  { type: "sending", role: "risk", recipient: "editor" },
];

/** Mid-run: 2 finished, 2 working, 2 queued; 5 messages, one still sending. */
export const liveActivity: SlimTeamActivitySummary = {
  turnId: "turn-1",
  participantCount: 6,
  deliveries: 4,
  live: { teammates, events: peerExchange, outputs: { summarizer: outputs.summarizer, reviewer: outputs.reviewer, risk: outputs.risk } },
};

const finishedEvents: SlimTeamProgressEvent[] = [
  ...peerExchange,
  { type: "handoff", role: "risk", recipient: "editor" },
  { type: "finished", role: "risk" },
  { type: "sending", role: "actions", recipient: "editor" },
  { type: "handoff", role: "actions", recipient: "editor" },
  { type: "finished", role: "actions" },
  { type: "started", role: "evidence" },
  { type: "sending", role: "evidence", recipient: "editor" },
  { type: "handoff", role: "evidence", recipient: "editor" },
  { type: "finished", role: "evidence" },
  { type: "started", role: "editor" },
  { type: "finished", role: "editor" },
];

const contributions = teammates.map(({ role, handle }) => ({
  handle, role, result: outputs[role]!, actorCreated: role === "editor",
  receivedFrom: role === "editor" ? ["summarizer", "reviewer", "risk", "actions", "evidence"]
    : role === "reviewer" ? ["summarizer"] : role === "actions" ? ["risk"] : [],
}));

export const finishedActivity: SlimTeamActivitySummary = { turnId: "turn-1", participantCount: 6, deliveries: 7 };
export const receipt: SlimTeamActivityDetails = { contributions, events: finishedEvents };
export const legacyReceipt: SlimTeamActivityDetails = { contributions };
export const partialReceipt: SlimTeamActivityDetails = { contributions: contributions.filter(({ role }) => role !== "evidence") };
