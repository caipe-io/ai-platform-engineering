/** @jest-environment node */
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { hasSlimTeammates, prepareSlimTeamTurn } from "../slim-team.server";
import { listSlimTeamActivity } from "../slim-activity.server";

const mockAccess = jest.fn();
const mockOwner = jest.fn();
const mockUse = jest.fn();
const mockDirectory = jest.fn();
const mockFind = jest.fn();
const mockUpdate = jest.fn();
jest.mock("@/app/api/v1/chat/_conversation-authz", () => ({
  authorizeConversationWriteAccess: (...args: unknown[]) => mockAccess(...args),
}));
jest.mock("@/lib/rbac/conversation-implicit-authz", () => ({
  isImplicitConversationOwner: (...args: unknown[]) => mockOwner(...args),
}));
jest.mock("@/lib/rbac/openfga-agent-authz", () => ({
  requireAgentUsePermission: (...args: unknown[]) => mockUse(...args),
}));
jest.mock("@/lib/chat-agent-directory.server", () => ({
  listChatDirectoryAgents: (...args: unknown[]) => mockDirectory(...args),
}));
jest.mock("@/lib/mongodb", () => ({ getCollection: async () => ({
  findOne: mockFind,
  updateOne: mockUpdate,
  find: () => ({ sort: () => ({ limit: () => ({ project: () => ({ toArray: async () => [] }) }) }) }),
}) }));

const summary = "a2a-remote-summary";
const review = "a2a-remote-review";
const auth = { subject: "example-owner", email: "owner@example.test" };
const fence = { _id: "test-fence", generation: "test-generation" };
const policy = { _id: "example-chat", mode: "team" as const, owner: auth.subject,
  sessionId: "example-session", generation: "test-policy", expiresAt: new Date(Date.now() + 60_000) };
const body = { agent_id: "primary", conversation_id: "example-chat", message: "Review the draft",
  client_context: { coordination_dispatch: "slim_team" } };
const chat = { _id: body.conversation_id, participants: [{ type: "agent", id: "primary" }], coordination_agents: [
  { agent_id: summary, handle: "summary", name: "Summary" },
  { agent_id: review, handle: "review", name: "Review" },
] };
const originalEnv = process.env;

beforeEach(() => {
  jest.resetAllMocks();
  process.env = { ...originalEnv, CAIPE_SLIM_TEAM_SOCKET: "/tmp/example.sock",
    CAIPE_SLIM_TEAM_PROFILES: JSON.stringify({ [summary]: "summarizer", [review]: "reviewer" }) };
  mockAccess.mockResolvedValue({ conversation: chat, denial: null });
  mockOwner.mockReturnValue(true);
  mockUse.mockResolvedValue(null);
  mockDirectory.mockResolvedValue([{ id: summary }, { id: review }]);
});

afterEach(() => { process.env = originalEnv; });

it("leaves every message without @team on the usual primary path", async () => {
  for (const clientContext of [undefined, { coordination_dispatch: "automatic" }, { coordination_dispatch: "direct" }]) {
    await expect(prepareSlimTeamTurn({ ...body, client_context: clientContext }, auth, fence, policy)).resolves.toBeNull();
  }
  expect(mockAccess).not.toHaveBeenCalled();
});

it("explains why @team cannot run instead of answering without the team", async () => {
  mockAccess.mockResolvedValue({ denial: null, conversation: { ...chat, coordination_agents: [] } });
  await expect(prepareSlimTeamTurn(body, auth, fence, policy))
    .rejects.toMatchObject({ statusCode: 409, message: "Add SLIM teammates to this chat before using @team." });
  expect(mockDirectory).not.toHaveBeenCalled();
  await expect(prepareSlimTeamTurn(body, auth, fence, { ...policy, mode: "mentions" as const }))
    .rejects.toMatchObject({ statusCode: 409, message: "Turn on Team coordination in this chat to use @team." });
  await expect(prepareSlimTeamTurn(body, auth, fence, { ...policy, owner: "someone-else" }))
    .rejects.toMatchObject({ statusCode: 403 });
  delete process.env.CAIPE_SLIM_TEAM_SOCKET;
  await expect(prepareSlimTeamTurn(body, auth, fence, policy)).rejects.toMatchObject({ statusCode: 503 });
});

it("reports @team as available only for configured teammates", () => {
  expect(hasSlimTeammates(chat.coordination_agents)).toBe(true);
  expect(hasSlimTeammates([{ agent_id: "a2a-remote-other" }])).toBe(false);
  process.env.CAIPE_SLIM_TEAM_PROFILES = "not json";
  expect(hasSlimTeammates(chat.coordination_agents)).toBe(false);
  delete process.env.CAIPE_SLIM_TEAM_SOCKET;
  expect(hasSlimTeammates(chat.coordination_agents)).toBe(false);
});

it("rejects a joined reviewer whose Directory record lacks approval", async () => {
  mockDirectory.mockResolvedValue([{ id: summary }]);
  await expect(prepareSlimTeamTurn(body, auth, fence, policy)).rejects.toMatchObject({ statusCode: 403 });
  expect(mockFind).not.toHaveBeenCalled();
});

it("rechecks both Use grants before reusing the frozen result", async () => {
  mockFind.mockResolvedValue({ slim_snapshot: { roster: [summary, review], message: "Combined inputs",
    requestHash: createHash("sha256").update(body.message).digest("hex") } });
  await expect(prepareSlimTeamTurn(body, auth, fence, policy)).resolves.toBe("Combined inputs");
  mockUse.mockImplementation(async ({ agentId }) => agentId === review ? new Response(null, { status: 403 }) : null);
  await expect(prepareSlimTeamTurn(body, auth, fence, policy)).rejects.toMatchObject({ statusCode: 403 });
});

it("uses only the persisted key and generation when a prior turn can be restored", async () => {
  mockFind.mockResolvedValue({ slim_snapshot: { roster: [summary, review], message: "Combined inputs",
    requestHash: createHash("sha256").update(body.message).digest("hex") } });
  const later = { ...fence, previous: { _id: fence._id, generation: "old-generation" } };
  await expect(prepareSlimTeamTurn(body, auth, later, policy)).resolves.toBe("Combined inputs");
  expect(mockFind).toHaveBeenCalledWith(fence);
});

it("records a verified handoff before the worker finishes the combined inputs", async () => {
  const directory = await mkdtemp("/tmp/slim-test-");
  const path = `${directory}/team.sock`;
  process.env.CAIPE_SLIM_TEAM_SOCKET = path;

  let complete!: (handoffRecorded: boolean) => void;
  const progressRecorded = new Promise<boolean>(resolve => { complete = resolve; });
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    response.writeHead(200, { "Content-Type": "application/x-ndjson" });
    response.write('{"type":"started","role":"summarizer"}\n');
    response.write('{"type":"finished","role":"summarizer","output":"Source recap"}\n');
    response.write('{"type":"sending","role":"summarizer","recipient":"reviewer"}\n{"type":"hand');
    response.write('off","role":"summarizer","recipient":"reviewer"}\n');
    if (!await progressRecorded) return response.destroy();
    response.end(JSON.stringify({ type: "result", result: {
      transport: "agentbridge-slimrpc",
      contributions: { summarizer: "Source recap", reviewer: "Review complete" },
      actors: body.roster.map(({ role, actor_key }: { role: string; actor_key: string }) => ({
        role, actor: `team-${actor_key}`, uid: "00000000-0000-4000-8000-000000000001", created: false,
      })),
      deliveries: 1,
    } }) + "\n");
  });
  try {
    await new Promise<void>(resolve => server.listen(path, resolve));
    mockFind.mockResolvedValue(null);
    mockUpdate.mockImplementation(async (_filter, update) => {
      if (update.$push?.["slim_progress.events"].type === "handoff") complete(true);
      if (update.$set?.slim_snapshot) mockFind.mockResolvedValue({ slim_snapshot: update.$set.slim_snapshot });
    });
    const timer = setTimeout(() => complete(false), 2000);
    try {
      await expect(prepareSlimTeamTurn({ ...body, turn_id: "turn-example" }, auth, fence, policy))
        .resolves.toContain("Review complete");
    } finally {
      clearTimeout(timer);
    }
    const writes = mockUpdate.mock.calls.map(([, update]) => update);
    const contribution = writes.findIndex(update => update.$set?.["slim_progress.outputs.summarizer"] === "Source recap");
    const sending = writes.findIndex(update => update.$push?.["slim_progress.events"].type === "sending");
    const delivered = writes.findIndex(update => update.$push?.["slim_progress.events"].type === "handoff");
    expect(contribution).toBeGreaterThanOrEqual(0);
    expect(sending).toBeGreaterThan(contribution);
    expect(delivered).toBeGreaterThan(sending);
    expect(mockUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ ...fence, owner_subject: auth.subject, "slim_progress.turnId": "turn-example" }),
      { $push: { "slim_progress.events": { type: "handoff", role: "summarizer", recipient: "reviewer" } } },
    );
    expect(writes.find(update => update.$set?.slim_snapshot).$set.slim_snapshot.activity.events).toEqual([
      { type: "started", role: "summarizer" },
      { type: "finished", role: "summarizer" },
      { type: "sending", role: "summarizer", recipient: "reviewer" },
      { type: "handoff", role: "summarizer", recipient: "reviewer" },
    ]);
  } finally {
    complete(false);
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

it("checks every teammate's Use permission before exposing any live output", async () => {
  const team = [
    { role: "summarizer", handle: "summary", agentId: summary },
    { role: "reviewer", handle: "review", agentId: review },
  ];
  const events = [{ type: "finished", role: "summarizer" }];
  const outputs = { summarizer: "Source recap" };
  mockFind.mockResolvedValue({ slim_progress: { turnId: "turn-example", teammates: team, events, outputs } });
  const [allowed] = await listSlimTeamActivity(body.conversation_id, auth, body.agent_id);
  expect(allowed.live).toEqual({
    teammates: [{ role: "summarizer", handle: "summary" }, { role: "reviewer", handle: "review" }],
    events, outputs,
  });

  mockUse.mockImplementation(async ({ agentId }) => agentId === review ? new Response(null, { status: 403 }) : null);
  const [denied] = await listSlimTeamActivity(body.conversation_id, auth, body.agent_id);
  expect(denied.live).not.toHaveProperty("outputs");
  expect(denied.live?.events).toEqual(events);
});
