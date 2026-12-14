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

it("gives each label no more room than the gap to its neighbours", () => {
  const nodes = (["summarizer", "reviewer", "risk", "actions", "editor"] as const).map(role => ({ role, handle: role, state: "waiting" as const, replied: false }));
  const { points } = layoutRoom(nodes, 320);
  const row = ["reviewer", "risk", "actions"].map(role => points.get(role as "reviewer")!);
  for (let index = 1; index < row.length; index++) {
    expect(row[index].x - row[index - 1].x).toBeGreaterThanOrEqual((row[index].labelWidth + row[index - 1].labelWidth) / 2);
  }
  expect(row[0].x - row[0].labelWidth / 2).toBeGreaterThanOrEqual(0);
  expect(row[2].x + row[2].labelWidth / 2).toBeLessThanOrEqual(320);
});

it("labels sandbox teammates with their runtime and says why one sat out", () => {
  const model = buildRoomModel({
    teammates: [{ role: "summarizer", handle: "summary", runtime: "actor" }, { role: "risk", handle: "risk", runtime: "codex" }],
    events: [{ type: "started", role: "risk" }, { type: "finished", role: "summarizer" }],
    unavailable: [{ role: "reviewer", handle: "review", reason: "SANDBOX_TIMED_OUT" }],
    live: false,
  });
  expect(model.nodes.find(node => node.role === "risk")?.runtime).toBe("codex");
  expect(model.nodes.find(node => node.role === "reviewer")).toMatchObject({ state: "unavailable", reason: "SANDBOX_TIMED_OUT" });
  expect(model.items).toContainEqual(expect.objectContaining({ kind: "message", role: "summarizer", runtime: "actor" }));
  expect(model.items).toContainEqual({ kind: "notice", id: "unavailable:reviewer", text: "@review sat out: it timed out." });
});
