import type { SlimTeamProgressEvent } from "@/lib/chat-coordination";
import { buildRoomModel, edgeId, filterRoomItems, layoutRoom } from "../room-model";

const teammates = [
  { role: "summarizer" as const, handle: "summary" },
  { role: "reviewer" as const, handle: "review" },
  { role: "risk" as const, handle: "risk" },
  { role: "editor" as const, handle: "edit" },
];

const events: SlimTeamProgressEvent[] = [
  { type: "started", role: "summarizer" },
  { type: "finished", role: "summarizer" },
  { type: "sending", role: "summarizer", recipient: "reviewer" },
  { type: "handoff", role: "summarizer", recipient: "reviewer" },
  { type: "handoff", role: "summarizer", recipient: "risk" },
  { type: "started", role: "reviewer" },
  { type: "started", role: "risk" },
  { type: "finished", role: "reviewer" },
  { type: "finished", role: "risk" },
  { type: "handoff", role: "reviewer", recipient: "risk", round: 2 },
  { type: "handoff", role: "risk", recipient: "reviewer", round: 2 },
  { type: "started", role: "reviewer", round: 2 },
  { type: "finished", role: "reviewer", round: 2 },
  { type: "sending", role: "risk", recipient: "editor" },
];

it("turns progress into nodes, edges and a feed in arrival order", () => {
  const model = buildRoomModel({
    teammates, events, live: true,
    outputs: { summarizer: "summary text", reviewer: "review note" },
    replies: { reviewer: "review reply" },
    unavailable: [{ handle: "proof", role: "evidence", reason: "DENY_NO_IDENTITY" }],
  });
  expect(model.nodes.map(node => [node.role, node.state])).toEqual([
    ["summarizer", "done"], ["reviewer", "done"], ["risk", "done"], ["evidence", "unavailable"], ["editor", "waiting"],
  ]);
  expect(model.nodes.find(node => node.role === "reviewer")?.replied).toBe(true);
  expect(model.items[0]).toEqual({ kind: "notice", id: "unavailable:evidence", text: "@proof sat out: its identity wasn't recognised." });

  const summary = model.items.find(item => item.id === "message:summarizer:1");
  expect(summary).toMatchObject({ text: "summary text", recipients: ["review", "risk"] });
  const reply = model.items.find(item => item.id === "message:reviewer:2");
  expect(reply).toMatchObject({ round: 2, text: "review reply", recipients: ["risk"], edgeIds: [edgeId("reviewer", "risk", 2)] });
  expect(model.items.some(item => item.id === "reply-round")).toBe(true);

  const sending = model.edges.find(edge => edge.id === edgeId("risk", "editor", 1));
  expect(sending?.delivered).toBe(false);
  expect(model.edges.find(edge => edge.id === edgeId("summarizer", "reviewer", 1))?.delivered).toBe(true);
  expect(model.textWithheld).toBe(false);
});

it("shows structure without text when outputs were withheld", () => {
  const model = buildRoomModel({ teammates, events, live: true });
  expect(model.textWithheld).toBe(true);
  expect(model.items.filter(item => item.kind === "message").every(item => !("text" in item))).toBe(true);
});

it("addresses the editor's answer to the primary", () => {
  const model = buildRoomModel({
    teammates, live: false, outputs: { editor: "final" },
    events: [{ type: "started", role: "editor" }, { type: "finished", role: "editor" }],
  });
  expect(model.items.find(item => item.kind === "message")).toMatchObject({ recipients: ["primary"], text: "final" });
});

it("filters by item kind and lays out three rows", () => {
  const model = buildRoomModel({ teammates, events, live: true });
  expect(filterRoomItems(model.items, "handoffs").every(item => item.kind === "handoff")).toBe(true);
  expect(filterRoomItems(model.items, "all")).toHaveLength(model.items.length);
  const { points, height } = layoutRoom(model.nodes, 300);
  expect(points.get("summarizer")?.y).toBeLessThan(points.get("reviewer")!.y);
  expect(points.get("reviewer")?.y).toBeLessThan(points.get("editor")!.y);
  expect(height).toBeGreaterThan(points.get("editor")!.y);
});
