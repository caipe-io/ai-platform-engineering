import { buildTeamView, gistOf, latestGists, links, progressText } from "../team-view";
import { finishedActivity, legacyReceipt, liveActivity, partialReceipt, receipt, teammates } from "../__test-utils__/team-run";

describe("buildTeamView", () => {
  it("derives member status, messages, and counts from a live run", () => {
    const view = buildTeamView(liveActivity);
    expect(view.state).toBe("working");
    expect(view.teammates.map(({ handle, status }) => [handle, status])).toEqual([
      ["summarizer", "finished"], ["reviewer", "finished"], ["risk", "working"],
      ["actions", "working"], ["evidence", "queued"], ["editor", "queued"],
    ]);
    expect(view.messages.map(({ id }) => id)).toEqual(["summarizer", "risk", "reviewer"]);
    expect(view.messages[0].recipients).toEqual([
      { handle: "reviewer", state: "received" }, { handle: "editor", state: "received" },
    ]);
    expect(view.counts).toEqual({ total: 6, finished: 2, didNotFinish: 0, messages: 3, deliveries: 4 });
    expect(view.finalResult).toBeUndefined();
    expect(view.teammates.find(({ handle }) => handle === "risk")?.action).toBe("Checking risks");
  });

  it("keeps each message once, with all its recipients, and never moves a recipient back to sending", () => {
    const view = buildTeamView({ ...liveActivity, live: { ...liveActivity.live!, events: [
      ...liveActivity.live!.events, { type: "sending", role: "summarizer", recipient: "reviewer" },
    ] } });
    const summarizer = view.messages.filter(({ id }) => id === "summarizer");
    expect(summarizer).toHaveLength(1);
    expect(summarizer[0].recipients).toContainEqual({ handle: "reviewer", state: "received" });
  });

  it("produces the same messages from a finished receipt as from the live run", () => {
    const fromReceipt = buildTeamView(finishedActivity, receipt);
    const fromLive = buildTeamView({ ...finishedActivity, live: { teammates, events: receipt.events!, outputs: Object.fromEntries(
      receipt.contributions.map(({ role, result }) => [role, result])) } });
    expect(fromReceipt.messages).toEqual(fromLive.messages);
    expect(fromReceipt.state).toBe("finished");
    expect(fromReceipt.hasTimeline).toBe(true);
    expect(fromReceipt.finalResult).toEqual({ handle: "editor", text: expect.stringContaining("Final answer") });
    expect(fromReceipt.counts).toMatchObject({ total: 6, finished: 6, didNotFinish: 0, deliveries: 7 });
    expect(fromReceipt.teammates.find(({ handle }) => handle === "editor")?.actorCreated).toBe(true);
  });

  it("falls back to recorded deliveries for legacy receipts without a timeline", () => {
    const view = buildTeamView(finishedActivity, legacyReceipt);
    expect(view.hasTimeline).toBe(false);
    expect(view.messages.every(({ order }) => order === undefined)).toBe(true);
    expect(links(view).every(({ state }) => state === "received")).toBe(true);
  });

  it("marks teammates that never returned a result as not finished", () => {
    const view = buildTeamView(finishedActivity, partialReceipt);
    expect(view.counts).toMatchObject({ total: 6, finished: 5, didNotFinish: 1 });
    expect(progressText(view)).toBe("5 of 6 done, 1 didn't finish");
  });

  it("uses summary counts before a receipt is loaded", () => {
    const view = buildTeamView(finishedActivity);
    expect(view.counts).toMatchObject({ total: 6, finished: 6, messages: 7, deliveries: 7 });
  });

  it("gives unknown roles the next free slot", () => {
    const view = buildTeamView(finishedActivity, { contributions: [
      ...receipt.contributions, { handle: "guest", result: "Hi", actorCreated: false, receivedFrom: [] },
    ] });
    expect(view.teammates.map(({ slot }) => slot)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });
});

describe("selectors", () => {
  it("returns the newest three messages with content, newest last", () => {
    const view = buildTeamView(liveActivity);
    expect(latestGists(view, 2).map(({ id }) => id)).toEqual(["risk", "reviewer"]);
  });

  it("keeps the strongest link state", () => {
    const view = buildTeamView(liveActivity);
    expect(links(view)).toContainEqual({ sender: "risk", recipient: "editor", state: "sending" });
    expect(links(view)).toContainEqual({ sender: "summarizer", recipient: "reviewer", state: "received" });
  });

  it("reports progress", () => {
    expect(progressText(buildTeamView(liveActivity))).toBe("2 of 6 teammates finished");
  });

  it("builds a one-line gist", () => {
    expect(gistOf("\n## Summary\nmore")).toBe("Summary");
    expect(gistOf("x".repeat(200))).toHaveLength(120);
    expect(gistOf("   ")).toBeUndefined();
  });
});
