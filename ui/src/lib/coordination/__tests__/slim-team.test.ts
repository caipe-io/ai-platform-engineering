/** @jest-environment node */
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { hasSlimTeammates, prepareSlimTeamTurn } from "../slim-team.server";
import { listSlimTeamActivity } from "../slim-activity.server";

// Placeholder Ed25519 did:key values: valid format, not real identities.
const exampleDid = (digit: string) => `did:key:z6Mk${digit.repeat(44)}`;

const mockAccess = jest.fn();
const mockOwner = jest.fn();
const mockUse = jest.fn();
const mockDirectory = jest.fn();
const mockFind = jest.fn();
const mockUpdate = jest.fn();
const mockFeatures = jest.fn();
const mockAudit = jest.fn();
jest.mock("../features.server", () => ({ getCoordinationFeatures: () => mockFeatures() }));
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
  approvedDirectoryCid: () => cid,
}));
const mockParticipants = jest.fn();
jest.mock("@/lib/rbac/conversation-participants", () => ({
  checkConversationParticipants: (...args: unknown[]) => mockParticipants(...args),
}));
jest.mock("@/lib/audit", () => ({ getAuditBackend: () => ({ write: (event: unknown) => mockAudit(event) }) }));
jest.mock("@/lib/mongodb", () => ({ getCollection: async () => ({
  findOne: mockFind,
  updateOne: mockUpdate,
  find: () => ({ sort: () => ({ limit: () => ({ project: () => ({ toArray: async () => [] }) }) }) }),
}) }));

const summary = "a2a-remote-summary";
const review = "a2a-remote-review";
const cid = "baeareiexampleexampleexample";
const summaryDid = exampleDid("1");
const reviewDid = exampleDid("2");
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
    CAIPE_SLIM_TEAM_PROFILES: JSON.stringify({ [summary]: "summarizer", [review]: "reviewer" }),
    CAIPE_SLIM_TEAM_IDENTITIES: JSON.stringify({ [summary]: { did: summaryDid, cid }, [review]: { did: reviewDid, cid } }) };
  mockAccess.mockResolvedValue({ conversation: chat, denial: null });
  mockOwner.mockReturnValue(true);
  mockUse.mockResolvedValue(null);
  mockDirectory.mockResolvedValue([{ id: summary }, { id: review }]);
  mockParticipants.mockImplementation(async (_chat: string, ids: string[]) => ids.map(() => true));
  mockFeatures.mockResolvedValue({ enabled: true, team: true, activity: true, sandbox: true });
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

it("refuses the turn when no teammate is admitted", async () => {
  mockDirectory.mockResolvedValue([]);
  await expect(prepareSlimTeamTurn(body, auth, fence, policy))
    .rejects.toMatchObject({ statusCode: 403, code: "TEAM_NO_ADMITTED_TEAMMATES" });
  expect(mockFind).not.toHaveBeenCalled();
});

it("fails closed when identity bindings are misconfigured", async () => {
  process.env.CAIPE_SLIM_TEAM_IDENTITIES = "not json";
  await expect(prepareSlimTeamTurn(body, auth, fence, policy))
    .rejects.toMatchObject({ statusCode: 503, code: "TEAM_IDENTITY_CONFIG_INVALID" });
  expect(mockDirectory).not.toHaveBeenCalled();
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
      refused: [],
      identities: body.roster.map(({ role, did }: { role: string; did: string }) => ({ role, did })),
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

type WorkerMember = { role: string; actor_key: string; agent_id: string; did: string; sandbox?: { tool: string; listener: string } };
type WorkerReply = (roster: WorkerMember[]) => { frames?: unknown[]; result?: Record<string, unknown> };

async function runWithWorker(reply: WorkerReply, run: () => Promise<unknown>): Promise<{ outcome: unknown; roster: WorkerMember[]; sent: Record<string, unknown> }> {
  const directory = await mkdtemp("/tmp/slim-test-");
  const path = `${directory}/team.sock`;
  process.env.CAIPE_SLIM_TEAM_SOCKET = path;
  let roster: WorkerMember[] = [];
  let sent: Record<string, unknown> = {};
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    sent = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    roster = sent.roster as WorkerMember[];
    const { frames = [], result } = reply(roster);
    response.writeHead(200, { "Content-Type": "application/x-ndjson" });
    for (const frame of frames) response.write(JSON.stringify(frame) + "\n");
    response.end(result ? JSON.stringify({ type: "result", result }) + "\n" : '{"type":"error"}\n');
  });
  try {
    await new Promise<void>(resolve => server.listen(path, resolve));
    mockFind.mockResolvedValue(null);
    mockUpdate.mockImplementation(async (_filter, update) => {
      if (update.$set?.slim_snapshot) mockFind.mockResolvedValue({ slim_snapshot: update.$set.slim_snapshot });
    });
    const outcome = await run().catch(error => error);
    return { outcome, roster, sent };
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
}

const teamResult = (ran: WorkerMember[], extra: Record<string, unknown> = {}) => ({
  transport: "agentbridge-slimrpc",
  contributions: Object.fromEntries(ran.map(member => [member.role, `${member.role} done`])),
  actors: ran.map(({ role, actor_key, sandbox }) => sandbox ? { role, runtime: "sandbox" }
    : { role, actor: `team-${actor_key}`, uid: "00000000-0000-4000-8000-000000000001", created: true }),
  deliveries: ran.length > 1 ? 1 : 0,
  refused: [],
  identities: ran.map(({ role, did }) => ({ role, did })),
  ...extra,
});

it("sends only admitted teammates with their bound DIDs and tells the primary who was refused", async () => {
  mockParticipants.mockImplementation(async (_chat: string, ids: string[]) => ids.map(id => id !== review));
  const { outcome, roster } = await runWithWorker(members => ({ result: teamResult(members) }), () => prepareSlimTeamTurn(body, auth, fence, policy));
  expect(roster).toEqual([expect.objectContaining({ role: "summarizer", agent_id: summary, did: summaryDid })]);
  expect(roster[0].actor_key).toMatch(/^[a-f0-9]{32}$/);
  expect(outcome).toContain("summarizer done");
  expect(outcome).toContain('"unavailable":[{"agent":"@review","reason":"not in this chat"}]');
  const snapshot = mockUpdate.mock.calls.map(([, update]) => update).find(update => update.$set?.slim_snapshot).$set.slim_snapshot;
  expect(snapshot.refused).toEqual([{ agentId: review, handle: "review", role: "reviewer", reason: "DENY_NOT_PARTICIPANT" }]);
});

it("drops a teammate the worker refused for an unrecognised identity", async () => {
  const { outcome } = await runWithWorker(members => {
    const ran = members.filter(member => member.role !== "reviewer");
    return {
      frames: [{ type: "refused", role: "reviewer", reason: "DENY_NO_IDENTITY" }, { type: "started", role: "summarizer" }],
      result: teamResult(ran, { refused: [{ role: "reviewer", reason: "DENY_NO_IDENTITY" }] }),
    };
  }, () => prepareSlimTeamTurn(body, auth, fence, policy));
  expect(outcome).toContain("summarizer done");
  expect(outcome).toContain('{"agent":"@review","reason":"its identity was not recognised"}');
});

it("rejects a run whose identities differ from the bound DIDs", async () => {
  const { outcome } = await runWithWorker(members => ({
    result: teamResult(members, { identities: members.map(({ role }) => ({ role, did: exampleDid("3") })) }),
  }), () => prepareSlimTeamTurn(body, auth, fence, policy));
  expect(outcome).toMatchObject({ statusCode: 502 });
});

it("rejects progress from a role after the worker refused it", async () => {
  const { outcome } = await runWithWorker(members => ({
    frames: [{ type: "refused", role: "reviewer", reason: "DENY_NO_IDENTITY" }, { type: "started", role: "reviewer" }],
    result: teamResult(members),
  }), () => prepareSlimTeamTurn(body, auth, fence, policy));
  expect(outcome).toBeInstanceOf(Error);
  expect(String(outcome)).toContain("approved roster");
});

it("withholds a teammate whose access is revoked while the team runs", async () => {
  let calls = 0;
  mockUse.mockImplementation(async ({ agentId }) => agentId === review && ++calls > 1 ? new Response(null, { status: 403 }) : null);
  const { outcome } = await runWithWorker(members => ({ result: teamResult(members) }), () => prepareSlimTeamTurn(body, auth, fence, policy));
  expect(outcome).toContain("summarizer done");
  expect(outcome).not.toContain("reviewer done");
  expect(outcome).toContain('{"agent":"@review","reason":"not permitted for you"}');
});

describe("reply round", () => {
  const risk = "a2a-remote-risk";
  const riskDid = exampleDid("3");
  const turnBody = { ...body, turn_id: "example-turn" };
  const replyFrames = [
    { type: "started", role: "reviewer" }, { type: "started", role: "risk" },
    { type: "finished", role: "reviewer", output: "reviewer note" }, { type: "finished", role: "risk", output: "risk note" },
    { type: "handoff", role: "reviewer", recipient: "risk", round: 2 }, { type: "handoff", role: "risk", recipient: "reviewer", round: 2 },
    { type: "started", role: "reviewer", round: 2 }, { type: "finished", role: "reviewer", output: "reviewer reply", round: 2 },
  ];

  beforeEach(() => {
    process.env.CAIPE_SLIM_TEAM_PROFILES = JSON.stringify({ [review]: "reviewer", [risk]: "risk" });
    process.env.CAIPE_SLIM_TEAM_IDENTITIES = JSON.stringify({ [review]: { did: reviewDid, cid }, [risk]: { did: riskDid, cid } });
    mockAccess.mockResolvedValue({ conversation: { ...chat, coordination_agents: [
      { agent_id: review, handle: "review", name: "Review" }, { agent_id: risk, handle: "risk", name: "Risk" },
    ] }, denial: null });
    mockDirectory.mockResolvedValue([{ id: review }, { id: risk }]);
  });

  it("asks for it, stores replies apart from first notes, and gives them to the primary", async () => {
    const { outcome, sent } = await runWithWorker(members => ({
      frames: replyFrames,
      result: teamResult(members, { deliveries: 2, replies: { reviewer: "reviewer reply", risk: "risk reply" } }),
    }), () => prepareSlimTeamTurn(turnBody, auth, fence, policy));
    expect(sent.discussion).toBe(true);
    expect(outcome).toContain('"reply":"reviewer reply"');
    const updates = mockUpdate.mock.calls.map(([, update]) => update);
    expect(updates).toContainEqual(expect.objectContaining({ $set: { "slim_progress.replies.reviewer": "reviewer reply" } }));
    expect(updates).toContainEqual(expect.objectContaining({ $set: { "slim_progress.outputs.reviewer": "reviewer note" } }));
    const activity = updates.find(update => update.$set?.slim_snapshot).$set.slim_snapshot.activity;
    expect(activity.replies).toEqual({ reviewer: "reviewer reply", risk: "risk reply" });
    expect(activity.contributions.find((item: { role: string }) => item.role === "reviewer").receivedFrom).toEqual(["risk"]);
  });

  it("rejects reply-round frames when the deployment turned the round off", async () => {
    process.env.CAIPE_SLIM_TEAM_DISCUSSION = "false";
    const { outcome, sent } = await runWithWorker(members => ({ frames: replyFrames, result: teamResult(members) }),
      () => prepareSlimTeamTurn(turnBody, auth, fence, policy));
    expect(sent).not.toHaveProperty("discussion");
    expect(String(outcome)).toContain("approved roster");
  });

  it("rejects replies from a role that is not an analyst", async () => {
    const { outcome } = await runWithWorker(members => ({
      result: teamResult(members, { deliveries: 2, replies: { editor: "not allowed" } }),
    }), () => prepareSlimTeamTurn(turnBody, auth, fence, policy));
    expect(outcome).toMatchObject({ statusCode: 502 });
  });
});

describe("sandbox teammates", () => {
  const sandbox = { tool: "claude-code", listener: "example-review" };
  const snapshotOf = () => mockUpdate.mock.calls.map(([, update]) => update).find(update => update.$set?.slim_snapshot).$set.slim_snapshot;

  beforeEach(() => {
    process.env.CAIPE_SLIM_TEAM_IDENTITIES = JSON.stringify({ [summary]: { did: summaryDid, cid }, [review]: { did: reviewDid, cid, sandbox } });
  });

  it("sends the sandbox with its listener, accepts its sandbox-shaped result and labels its runtime", async () => {
    const { outcome, roster } = await runWithWorker(members => ({ result: teamResult(members) }),
      () => prepareSlimTeamTurn({ ...body, turn_id: "example-turn" }, auth, fence, policy));
    expect(roster).toEqual([
      expect.not.objectContaining({ sandbox: expect.anything() }),
      expect.objectContaining({ role: "reviewer", did: reviewDid, sandbox }),
    ]);
    expect(outcome).toContain("reviewer done");
    const contributions = snapshotOf().activity.contributions;
    expect(contributions.map(({ role, runtime, actorCreated }: Record<string, unknown>) => ({ role, runtime, actorCreated }))).toEqual([
      { role: "summarizer", runtime: "actor", actorCreated: true },
      { role: "reviewer", runtime: "claude-code", actorCreated: false },
    ]);
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({
      type: "agent_team_sandbox_task", outcome: "allow", resource_id: review, identity: reviewDid,
    }));
    expect(JSON.stringify(mockAudit.mock.calls)).not.toContain(body.message);
  });

  it("rejects an actor-shaped result for a sandbox role", async () => {
    const { outcome } = await runWithWorker(members => ({
      result: teamResult(members.map(member => ({ ...member, sandbox: undefined }))),
    }), () => prepareSlimTeamTurn(body, auth, fence, policy));
    expect(outcome).toMatchObject({ statusCode: 502 });
  });

  it("keeps the sandbox out of the turn while the switch is off", async () => {
    mockFeatures.mockResolvedValue({ enabled: true, team: true, activity: true, sandbox: false });
    const { outcome, roster } = await runWithWorker(members => ({ result: teamResult(members) }),
      () => prepareSlimTeamTurn(body, auth, fence, policy));
    expect(roster.map(member => member.role)).toEqual(["summarizer"]);
    expect(outcome).toContain('{"agent":"@review","reason":"sandbox teammates are turned off"}');
    expect(snapshotOf().refused).toEqual([{ agentId: review, handle: "review", role: "reviewer", reason: "DENY_SANDBOX_DISABLED" }]);
  });

  it("lets a sandbox sit out mid-turn and tells the primary why", async () => {
    const { outcome } = await runWithWorker(members => ({
      frames: [{ type: "started", role: "summarizer" }, { type: "started", role: "reviewer" },
        { type: "refused", role: "reviewer", reason: "SANDBOX_TIMED_OUT" }],
      result: teamResult(members.filter(member => member.role !== "reviewer"),
        { refused: [{ role: "reviewer", reason: "SANDBOX_TIMED_OUT" }] }),
    }), () => prepareSlimTeamTurn({ ...body, turn_id: "example-turn" }, auth, fence, policy));
    expect(outcome).toContain("summarizer done");
    expect(outcome).toContain('{"agent":"@review","reason":"it took too long to answer"}');
    expect(mockUpdate).toHaveBeenCalledWith(expect.anything(),
      { $push: { "slim_progress.unavailable": { handle: "review", role: "reviewer", reason: "SANDBOX_TIMED_OUT" } } });
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({
      type: "agent_team_sandbox_task", outcome: "deny", reason_code: "SANDBOX_TIMED_OUT",
    }));
  });

  it("rejects a sit-out for a teammate that is not a sandbox", async () => {
    const { outcome } = await runWithWorker(members => ({
      frames: [{ type: "started", role: "summarizer" }, { type: "refused", role: "summarizer", reason: "SANDBOX_FAILED" }],
      result: teamResult(members),
    }), () => prepareSlimTeamTurn(body, auth, fence, policy));
    expect(String(outcome)).toContain("Unexpected SLIM refusal frame");
  });

  it("never reads the sandbox switch for a team without sandboxes", async () => {
    process.env.CAIPE_SLIM_TEAM_IDENTITIES = JSON.stringify({ [summary]: { did: summaryDid, cid }, [review]: { did: reviewDid, cid } });
    const { outcome } = await runWithWorker(members => ({ result: teamResult(members) }), () => prepareSlimTeamTurn(body, auth, fence, policy));
    expect(outcome).toContain("reviewer done");
    expect(mockFeatures).not.toHaveBeenCalled();
  });
});
