import { expect, test, type Page } from "@playwright/test";

import type { SlimTeamActivityDetails, SlimTeamActivitySummary, SlimTeamProgressEvent, SlimTeamRole } from "../../src/lib/chat-coordination";
import { installChatBootMocks, installTestSession } from "./_helpers";
import { mockedRbacEnabled } from "./_mocked-rbac";

const conversationId = "example-team-room";
const ownerEmail = "member@example.com";
const analysts: SlimTeamRole[] = ["reviewer", "risk", "actions"];
const teammates = (["summarizer", ...analysts, "editor"] as SlimTeamRole[]).map(role => ({ role, handle: role }));

// Round 1: the summarizer hands off, analysts and the editor answer.
// Round 2: each analyst replies to the other two.
const events: SlimTeamProgressEvent[] = [
  { type: "started", role: "summarizer" },
  { type: "finished", role: "summarizer" },
  ...[...analysts, "editor" as const].map(recipient => ({ type: "handoff" as const, role: "summarizer" as const, recipient })),
  ...analysts.flatMap(role => [{ type: "started" as const, role }, { type: "finished" as const, role }]),
  ...analysts.flatMap(role => [
    { type: "started" as const, role, round: 2 as const },
    ...analysts.filter(peer => peer !== role).map(recipient => ({ type: "handoff" as const, role, recipient, round: 2 as const })),
    { type: "finished" as const, role, round: 2 as const },
  ]),
  { type: "started", role: "editor" },
  { type: "finished", role: "editor" },
];
const outputs = Object.fromEntries(teammates.map(({ role }) => [role, `Notes from ${role}.`]));
const replies = Object.fromEntries(analysts.map(role => [role, `Reply from ${role}.`]));
const unavailable = [{ handle: "evidence", role: "evidence" as const, reason: "DENY_NO_IDENTITY" as const }];

const latestTurn = "example-turn-2";
const olderTurn = "example-turn-1";
const olderDetails: SlimTeamActivityDetails = {
  contributions: (["summarizer", "reviewer", "editor"] as SlimTeamRole[]).map(role => ({
    handle: role, role, result: `Earlier notes from ${role}.`, actorCreated: true, receivedFrom: [],
  })),
  events: [
    { type: "finished", role: "summarizer" },
    { type: "handoff", role: "summarizer", recipient: "reviewer" },
    { type: "finished", role: "reviewer" },
    { type: "finished", role: "editor" },
  ],
};
const latestDetails: SlimTeamActivityDetails = {
  contributions: teammates.map(({ role, handle }) => ({ handle, role, result: outputs[role], actorCreated: true, receivedFrom: [] })),
  events, replies, unavailable,
};

/** Serves the chat's team membership; the latest turn is live until `finish()`. */
async function bootTeamChat(page: Page) {
  const env = {
    baseUrl: process.env.CAIPE_UI_BASE_URL ?? "http://localhost:3000",
    keycloakUrl: process.env.KEYCLOAK_URL ?? "http://localhost:7080",
    keycloakRealm: process.env.KEYCLOAK_REALM ?? "example",
    user: { email: ownerEmail, password: "" },
  };
  await installChatBootMocks(page, env, { conversationId, agentId: "example-agent", title: "Team investigation" });
  await installTestSession(page, env, { email: ownerEmail, subject: "example-member", role: "user" });
  await page.route("**/api/v1/chat/stream/status", route => route.fulfill({ json: { running: false } }));

  let live = true;
  const detailRequests: string[] = [];
  const turns = (): SlimTeamActivitySummary[] => [
    {
      turnId: latestTurn, participantCount: teammates.length, deliveries: 10,
      ...(live && { live: { teammates, events, outputs, replies, unavailable } }),
    },
    { turnId: olderTurn, participantCount: 3, deliveries: 1 },
  ];
  await page.route(`**/api/chat/conversations/${conversationId}/agents**`, async route => {
    if (route.request().method() !== "GET") return route.fulfill({ json: { success: true, data: {} } });
    const turnId = new URL(route.request().url()).searchParams.get("slim_activity");
    if (turnId) {
      detailRequests.push(turnId);
      const { contributions, ...rest } = turnId === olderTurn ? olderDetails : latestDetails;
      return route.fulfill({ json: { success: true, data: contributions, ...rest } });
    }
    return route.fulfill({
      json: {
        success: true,
        data: {
          enabled: true, team_available: true, activity_available: true, slim_team_available: true,
          agents: [], can_manage: true, available: true, mode: "mentions", handoffs: [], slim_activity: turns(),
        },
      },
    });
  });

  return {
    detailRequests,
    /** End the live turn and make the chat reload its membership now. */
    finish: async () => {
      live = false;
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    },
  };
}

test.describe("chat team room", () => {
  test.beforeEach(() => {
    test.skip(!mockedRbacEnabled() || !process.env.NEXTAUTH_SECRET, "Enable mocked RBAC and configure the local session database.");
  });

  test("follows a live team turn, keeps its replay, and lets the owner close and reopen the room", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const team = await bootTeamChat(page);
    await page.goto(`/chat/${conversationId}`);

    // A live turn opens the room by itself.
    const room = page.getByRole("region", { name: "Team room" });
    await expect(room).toBeVisible({ timeout: 30_000 });
    await expect(room.getByText("Live", { exact: true })).toBeVisible();

    const graph = room.getByRole("img", { name: /^Team: / });
    await expect(graph).toHaveAccessibleName(/@evidence, evidence, sat out/);
    await expect(graph).toHaveAccessibleName(/@reviewer, reviewer, done, replied/);
    await expect(graph).toHaveAccessibleName(/@editor, editor, done(;|$)/);

    const feed = room.getByRole("list", { name: "Team room feed" });
    const items = feed.locator(":scope > li");
    await expect(feed.getByText("@evidence sat out: its identity wasn't recognised.")).toBeVisible();
    await expect(feed.getByText("Analysts are reading each other's notes and replying.")).toBeVisible();
    await expect(feed.getByRole("button", { name: /^@summarizer delivered to @reviewer, @risk, @actions, @editor\s*Delivered over SLIM$/ })).toBeVisible();
    await expect(feed.getByRole("button", { name: "@reviewer replied to @risk, @actions" })).toBeVisible();
    await expect(feed.getByRole("button", { name: "@editor to primary" })).toBeVisible();
    await expect(feed.getByText("Reply from risk.")).toBeVisible();
    // 2 notices, 1 + 3 handoffs, 1 + 3 + 3 + 1 messages.
    await expect(items).toHaveCount(14);

    // Filters narrow the feed and report which one is on.
    const filters = room.getByRole("group", { name: "Show" });
    for (const [label, count] of [["Messages", 8], ["Handoffs", 4], ["Room", 2], ["All", 14]] as const) {
      await filters.getByRole("button", { name: label, exact: true }).click();
      await expect(filters.getByRole("button", { name: label, exact: true })).toHaveAttribute("aria-pressed", "true");
      await expect(items).toHaveCount(count);
    }

    // Picking an item marks it as selected.
    const handoff = feed.getByRole("button", { name: /^@summarizer delivered to/ });
    await handoff.click();
    await expect(handoff).toHaveAttribute("aria-pressed", "true");
    await testInfo.attach("Live team room", { body: await room.screenshot({ animations: "disabled" }), contentType: "image/png" });

    // The room stays open after the turn ends and replays the stored turn.
    await team.finish();
    await expect(room.getByText("Live", { exact: true })).toHaveCount(0);
    await expect(room).toBeVisible();
    await expect.poll(() => team.detailRequests).toContain(latestTurn);
    await expect(feed.getByRole("button", { name: "@reviewer replied to @risk, @actions" })).toBeVisible();
    await expect(items).toHaveCount(14);

    // Older turns load on demand from the turn picker.
    const picker = room.getByRole("combobox");
    await expect(picker.locator("option")).toHaveText(["Latest turn · 5 teammates", "Turn 1 · 3 teammates"]);
    await picker.selectOption({ label: "Turn 1 · 3 teammates" });
    await expect.poll(() => team.detailRequests).toContain(olderTurn);
    await expect(graph).toHaveAccessibleName("Team: @summarizer, summarizer, done; @reviewer, reviewer, done; @editor, editor, done");
    await expect(feed.getByRole("button", { name: /^@summarizer delivered to @reviewer\s*Delivered over SLIM$/ })).toBeVisible();
    await expect(feed.getByText("Earlier notes from editor.")).toBeVisible();

    // Closing hides the room until the owner reopens it.
    await room.getByRole("button", { name: "Close team room" }).click();
    await expect(room).toHaveCount(0);
    const reopen = page.getByRole("button", { name: "Open team room" });
    await expect(reopen).toBeVisible();
    await reopen.click();
    await expect(page.getByRole("region", { name: "Team room" })).toBeVisible();
  });

  test("keeps the chat usable beside the room", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await bootTeamChat(page);
    await page.goto(`/chat/${conversationId}`);
    const room = page.getByRole("region", { name: "Team room" });
    await expect(room).toBeVisible({ timeout: 30_000 });
    // The room may take space from the chat only down to its 360px minimum (less separator rounding).
    const chat = page.locator('[data-panel][id="chat"]');
    await expect(chat.getByRole("textbox").first()).toBeVisible();
    const box = await chat.boundingBox();
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(350);
  });
});
