/** @jest-environment node */
import { NextRequest, NextResponse } from "next/server";
import { GET, POST, PATCH } from "./route";

const mockRemoteAgent = jest.fn();
const mockRemoteUse = jest.fn();
const mockPrepareRemote = jest.fn();
const mockFindDirectoryAgents = jest.fn();
const mockListDirectoryAgents = jest.fn();
jest.mock("@/lib/chat-agent-directory.server", () => ({
  chatDirectoryAvailable: () => true,
  findChatDirectoryAgents: (...args: unknown[]) => mockFindDirectoryAgents(...args),
  listChatDirectoryAgents: (...args: unknown[]) => mockListDirectoryAgents(...args),
}));
jest.mock("@/lib/chat-a2a.server", () => ({
  a2aRegistryId: (id: string) => id.startsWith("a2a-remote-") ? id.slice(4) : null,
  availableChatA2AAgents: async () => [],
  chatA2AAgent: (...args: unknown[]) => mockRemoteAgent(...args),
  requireChatA2AUse: (...args: unknown[]) => mockRemoteUse(...args),
  prepareChatA2AExecution: (...args: unknown[]) => mockPrepareRemote(...args),
}));
const mockFeatures = jest.fn();
jest.mock("@/lib/coordination/features.server", () => ({ getCoordinationFeatures: () => mockFeatures() }));
const mockSetPolicy = jest.fn();
jest.mock("@/lib/coordination/policy.server", () => ({ coordinationPolicy: async () => null, setCoordinationPolicy: (...args: unknown[]) => mockSetPolicy(...args) }));
const mockStop = jest.fn();
const mockSlimActivity = jest.fn();
const mockSlimActivitySummaries = jest.fn();
jest.mock("@/lib/coordination/slim-activity.server", () => ({
  ...jest.requireActual("@/lib/coordination/slim-activity.server"),
  getSlimTeamActivity: (...args: unknown[]) => mockSlimActivity(...args),
  listSlimTeamActivity: (...args: unknown[]) => mockSlimActivitySummaries(...args),
}));
jest.mock("@/lib/coordination/handoffs.server", () => ({ listHandoffs: async () => [], stopHandoffs: (...args: unknown[]) => mockStop(...args) }));
const mockRead = jest.fn();
const mockUse = jest.fn();
const mockOwner = jest.fn();
const mockFindAgent = jest.fn();
const mockUpdate = jest.fn();
const mockApp = jest.fn();
const mockRuntime = jest.fn();
const mockStatus = jest.fn();
jest.mock("@/app/api/v1/chat/_stream-auth", () => ({ authenticateChatStreamRequest: async () => ({ subject: "owner", email: "owner@example.test" }) }));
jest.mock("@/app/api/v1/chat/_conversation-authz", () => ({ authorizeConversationReadAccess: (...args: unknown[]) => mockRead(...args) }));
jest.mock("@/lib/rbac/openfga-agent-authz", () => ({ requireAgentUsePermission: (...args: unknown[]) => mockUse(...args) }));
const mockWriteParticipant = jest.fn();
jest.mock("@/lib/rbac/conversation-participants", () => ({ writeConversationParticipant: (...args: unknown[]) => mockWriteParticipant(...args) }));
jest.mock("@/lib/rbac/conversation-implicit-authz", () => ({ isImplicitConversationOwner: (...args: unknown[]) => mockOwner(...args) }));
jest.mock("@/lib/harness-engine-proxy", () => ({ isHarnessEngineConfigured: () => true }));
jest.mock("@/lib/harness-gateway", () => ({ resolveHarnessGatewayTarget: (...args: unknown[]) => mockRuntime(...args), getHarnessConversationStatus: (...args: unknown[]) => mockStatus(...args) }));
jest.mock("@/lib/agentic-apps/assistant-stream", () => ({ findAgenticAppAssistantStream: (...args: unknown[]) => mockApp(...args) }));
jest.mock("@/lib/mongodb", () => ({ getCollection: async (name: string) => name === "dynamic_agents" ? { findOne: mockFindAgent } : { updateOne: mockUpdate } }));
jest.mock("@/lib/api-middleware", () => {
  const { ApiError } = jest.requireActual("@/lib/api-error");
  const { NextResponse } = jest.requireActual("next/server");
  return { ApiError, validateConversationId: () => true, withErrorHandler: (handler: (...args: unknown[]) => Promise<Response>) => async (...args: unknown[]) => {
    try { return await handler(...args); } catch (error) { return NextResponse.json({ error: (error as Error).message }, { status: (error as { statusCode: number }).statusCode || 500 }); }
  } };
});
const conversation = { _id: "chat-example", owner_id: "owner@example.test", client_type: "webui", participants: [{ type: "agent", id: "agent-primary" }] };
const context = { params: Promise.resolve({ id: conversation._id }) };
const request = (body: unknown = { agent_id: "agent-helper", handle: "reviewer" }) => new NextRequest("https://example.test/api/chat/conversations/chat-example/agents", { method: "POST", body: JSON.stringify(body) });
beforeEach(() => {
  jest.resetAllMocks();
  mockFeatures.mockResolvedValue({ enabled: true, team: true });
  mockRead.mockResolvedValue({ conversation, denial: null });
  mockOwner.mockReturnValue(true);
  mockUse.mockResolvedValue(null);
  mockFindAgent.mockResolvedValue({ _id: "agent-helper", name: "Helper", enabled: true });
  mockUpdate.mockResolvedValue({ modifiedCount: 1 });
  mockRuntime.mockResolvedValue({ kind: "harness_engine" });
  mockStatus.mockResolvedValue(null);
  mockWriteParticipant.mockResolvedValue({ enabled: true, writes: 1, deletes: 0 });
});
it("adds a member atomically without replacing the primary or granting permissions", async () => {
  const response = await POST(request(), context);
  expect(response.status).toBe(201);
  expect(mockUse).toHaveBeenCalledWith(expect.objectContaining({ subject: "owner", agentId: "agent-helper" }));
  expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({
    "coordination_agents.7": { $exists: false },
    coordination_agents: { $not: { $elemMatch: { $or: [{ agent_id: "agent-helper" }, { handle: "reviewer" }] } } },
  }), { $push: { coordination_agents: expect.objectContaining({ agent_id: "agent-helper", handle: "reviewer", added_by: "owner" }) }, $set: { updated_at: expect.any(Date) } });
  expect(conversation.participants).toEqual([{ type: "agent", id: "agent-primary" }]);
});
it("allows a shared viewer to read membership, but not attach agents", async () => {
  mockOwner.mockReturnValue(false);
  const read = await GET(new NextRequest("https://example.test/api/chat/conversations/chat-example/agents"), context);
  expect((await read.json()).data.can_manage).toBe(false);
  expect((await POST(request(), context)).status).toBe(403);
  expect(mockUse).not.toHaveBeenCalled();
  expect(mockUpdate).not.toHaveBeenCalled();
});

it("returns uncached skill matches only to the chat owner", async () => {
  const search = new NextRequest("https://example.test/api/chat/conversations/chat-example/agents?skill=summarization");
  const match = { id: "a2a-remote-example", name: "Summary helper", skill: "summarization" };
  mockFindDirectoryAgents.mockResolvedValue([match]);
  const response = await GET(search, context);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect((await response.json()).data.matches).toEqual([match]);
  expect(mockFindDirectoryAgents).toHaveBeenCalledWith(
    expect.objectContaining({ subject: "owner" }), conversation, "summarization", search.signal,
  );
  mockFindDirectoryAgents.mockClear();
  mockOwner.mockReturnValue(false);
  expect((await GET(search, context)).status).toBe(403);
  expect(mockFindDirectoryAgents).not.toHaveBeenCalled();
});

it("returns the uncached Directory skill catalog only to the chat owner", async () => {
  const search = new NextRequest("https://example.test/api/chat/conversations/chat-example/agents?directory=skills");
  const agent = { id: "a2a-remote-example", name: "Summary helper", skills: ["language/summarization"] };
  mockListDirectoryAgents.mockResolvedValue([agent]);
  const response = await GET(search, context);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect((await response.json()).data.agents).toEqual([agent]);
  expect(mockListDirectoryAgents).toHaveBeenCalledWith(expect.objectContaining({ subject: "owner" }), search.signal);
  mockListDirectoryAgents.mockClear();
  mockOwner.mockReturnValue(false);
  expect((await GET(search, context)).status).toBe(403);
  expect(mockListDirectoryAgents).not.toHaveBeenCalled();
});
it("honors the current caller's Use denial", async () => {
  mockUse.mockResolvedValue(NextResponse.json({ error: "Denied" }, { status: 403 }));
  expect((await POST(request(), context)).status).toBe(403);
  expect(mockFindAgent).not.toHaveBeenCalled();
  expect(mockUpdate).not.toHaveBeenCalled();
});
it.each(["primary", "team", "UPPER", "bad handle", "$operator", "x"])("rejects an invalid/reserved handle %s", async handle => {
  expect((await POST(request({ agent_id: "agent-helper", handle }), context)).status).toBe(400);
  expect(mockUpdate).not.toHaveBeenCalled();
});
it("reports a raced duplicate/full list rather than claiming it joined", async () => {
  mockUpdate.mockResolvedValue({ modifiedCount: 0 });
  expect((await POST(request(), context)).status).toBe(409);
});
it("does not change a native primary session when attachment requires migration", async () => {
  mockRuntime.mockResolvedValue({ kind: "dynamic_agents" });
  expect((await POST(request(), context)).status).toBe(409);
  expect(mockUpdate).not.toHaveBeenCalled();
});
it("rejects disabled agents and app-owned assistants", async () => {
  mockFindAgent.mockResolvedValueOnce({ enabled: false });
  expect((await POST(request(), context)).status).toBe(409);
  mockApp.mockImplementation(id => id === "agent-helper" ? {} : null);
  expect((await POST(request(), context)).status).toBe(409);
  expect(mockUpdate).not.toHaveBeenCalled();
});

it("keeps shared viewers from authorizing background handoffs", async () => {
  mockOwner.mockReturnValue(false);
  expect((await PATCH(request({ mode: "team" }), context)).status).toBe(403);
  expect(mockSetPolicy).not.toHaveBeenCalled();
});
it("requires a joined agent before team mode and rejects unknown modes", async () => {
  expect((await PATCH(request({ mode: "team" }), context)).status).toBe(409);
  expect((await PATCH(request({ mode: "unknown" }), context)).status).toBe(400);
  expect(mockSetPolicy).not.toHaveBeenCalled();
});
it("binds team authorization to the authenticated owner instead of request identity", async () => {
  mockRead.mockResolvedValue({ conversation: { ...conversation, coordination_agents: [{ agent_id: "agent-helper", handle: "helper" }] }, denial: null });
  const change = request({ mode: "team", owner: "other-user" });
  expect((await PATCH(change, context)).status).toBe(200);
  expect(mockSetPolicy).toHaveBeenCalledWith(change, "chat-example", "owner", "team");
});

it("joins an authorized registered A2A participant without creating a dynamic agent", async () => {
  mockRemoteAgent.mockResolvedValue({ _id: "a2a-remote-example", name: "Example remote", enabled: true });
  mockRemoteUse.mockResolvedValue(null);
  const response = await POST(request({ agent_id: "a2a-remote-example", handle: "remote-helper" }), context);
  expect(response.status).toBe(201);
  expect(mockPrepareRemote).toHaveBeenCalledWith("a2a-remote-example", expect.objectContaining({ subject: "owner" }));
  expect(mockFindAgent).not.toHaveBeenCalled();
  expect(mockUpdate.mock.calls[0][1].$push.coordination_agents.agent_id).toBe("a2a-remote-example");
});
it("does not attach a disabled or unauthorized remote agent", async () => {
  mockRemoteAgent.mockResolvedValueOnce(null);
  expect((await POST(request({ agent_id: "a2a-remote-example", handle: "remote-helper" }), context)).status).toBe(409);
  mockRemoteAgent.mockResolvedValue({ enabled: true });
  mockRemoteUse.mockResolvedValue(NextResponse.json({}, { status: 403 }));
  expect((await POST(request({ agent_id: "a2a-remote-example", handle: "remote-helper" }), context)).status).toBe(403);
  expect(mockPrepareRemote).not.toHaveBeenCalled();
  expect(mockUpdate).not.toHaveBeenCalled();
});
describe("sandbox teammates", () => {
  const sandboxAgent = "a2a-remote-example";
  const originalEnv = process.env;
  beforeEach(() => {
    // Placeholder Ed25519 did:key: valid format, not a real identity.
    process.env = { ...originalEnv, CAIPE_SLIM_TEAM_SOCKET: "/tmp/example.sock",
      CAIPE_SLIM_TEAM_PROFILES: JSON.stringify({ [sandboxAgent]: "risk" }),
      CAIPE_SLIM_TEAM_IDENTITIES: JSON.stringify({ [sandboxAgent]: { did: `did:key:z6Mk${"1".repeat(44)}`,
        cid: "baeareiexampleexampleexample", sandbox: { tool: "codex", listener: "example-risk" } } }) };
    mockRemoteAgent.mockResolvedValue({ _id: sandboxAgent, name: "Example remote", enabled: true });
    mockRemoteUse.mockResolvedValue(null);
  });
  afterEach(() => { process.env = originalEnv; });

  it("cannot be added while the administrator has them turned off", async () => {
    mockFeatures.mockResolvedValue({ enabled: true, team: true, sandbox: false });
    const response = await POST(request({ agent_id: sandboxAgent, handle: "risk" }), context);
    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe("Sandbox teammates are turned off by the administrator.");
    expect(mockUpdate).not.toHaveBeenCalled();
    mockFeatures.mockResolvedValue({ enabled: true, team: true, sandbox: true });
    expect((await POST(request({ agent_id: sandboxAgent, handle: "risk" }), context)).status).toBe(201);
  });

  it("reports what runs each SLIM teammate", async () => {
    mockFeatures.mockResolvedValue({ enabled: true, team: true, sandbox: true });
    mockRead.mockResolvedValue({ conversation: { ...conversation, coordination_agents: [
      { agent_id: sandboxAgent, handle: "risk" }, { agent_id: "agent-helper", handle: "helper" },
    ] }, denial: null });
    const data = (await (await GET(request(), context)).json()).data;
    expect(data.runtimes).toEqual({ [sandboxAgent]: "codex" });
    expect(data.sandbox_available).toBe(true);
  });

  it("tells the add dialog what runs a directory match", async () => {
    mockFeatures.mockResolvedValue({ enabled: true, team: true, sandbox: true });
    mockListDirectoryAgents.mockResolvedValue([{ id: sandboxAgent, name: "Example remote", skills: [] }, { id: "a2a-remote-other", name: "Other", skills: [] }]);
    const response = await GET(new NextRequest("https://example.test/api/chat/conversations/chat-example/agents?directory=skills"), context);
    expect((await response.json()).data.agents).toEqual([
      { id: sandboxAgent, name: "Example remote", skills: [], runtime: "codex" },
      { id: "a2a-remote-other", name: "Other", skills: [] },
    ]);
  });
});

it("keeps history readable but blocks attachment when coordination is disabled", async () => {
  mockFeatures.mockResolvedValue({ enabled: false, team: false });
  const response = await GET(request(), context);
  expect((await response.json()).data).toMatchObject({ enabled: false, team_available: false, can_manage: false, available: false });
  expect((await POST(request(), context)).status).toBe(403);
  expect(mockUpdate).not.toHaveBeenCalled();
});
it("rejects enabling team handoffs independently of manual agent attachment", async () => {
  mockFeatures.mockResolvedValue({ enabled: true, team: false });
  expect((await POST(request(), context)).status).toBe(201);
  expect((await PATCH(request({ mode: "team" }), context)).status).toBe(403);
  expect(mockSetPolicy).not.toHaveBeenCalled();
  expect((await PATCH(request({ mode: "mentions" }), context)).status).toBe(200);
});

it("automatically prepares the owner's existing sign-in policy for a normal team request", async () => {
  mockRead.mockResolvedValue({ conversation: { ...conversation, coordination_agents: [{ agent_id: "agent-helper", handle: "helper" }] }, denial: null });
  const automatic = request({ mode: "automatic" });
  expect((await PATCH(automatic, context)).status).toBe(200);
  expect(mockSetPolicy).toHaveBeenCalledWith(automatic, "chat-example", "owner", "team");
});
it("leaves delegation off when its deployment ceiling is disabled", async () => {
  mockFeatures.mockResolvedValue({ enabled: true, team: false });
  expect((await PATCH(request({ mode: "automatic" }), context)).status).toBe(200);
  expect(mockSetPolicy).not.toHaveBeenCalled();
});
it("limits Stop team to the chat owner", async () => {
  mockOwner.mockReturnValue(false);
  expect((await PATCH(request({ action: "stop" }), context)).status).toBe(403);
  expect(mockStop).not.toHaveBeenCalled();
  mockOwner.mockReturnValue(true);
  expect((await PATCH(request({ action: "stop" }), context)).status).toBe(200);
  expect(mockStop).toHaveBeenCalledWith(expect.objectContaining({ subject: "owner" }), conversation);
});

it("records the joined agent as a participant of this chat", async () => {
  const response = await POST(request(), context);
  expect(response.status).toBe(201);
  expect(mockWriteParticipant).toHaveBeenCalledWith("chat-example", "agent-helper");
});
it("undoes the join when the participant record cannot be written", async () => {
  mockWriteParticipant.mockRejectedValueOnce(new Error("OpenFGA unavailable"));
  const response = await POST(request(), context);
  expect(response.status).toBe(503);
  expect(mockUpdate).toHaveBeenLastCalledWith(
    { _id: "chat-example" },
    { $pull: { coordination_agents: { agent_id: "agent-helper", added_at: expect.any(String) } } },
  );
});
it("does not write a participant when the join itself is refused", async () => {
  mockUpdate.mockResolvedValueOnce({ modifiedCount: 0 });
  expect((await POST(request(), context)).status).toBe(409);
  expect(mockWriteParticipant).not.toHaveBeenCalled();
});
describe("SLIM turn activity", () => {
  const savedSocket = process.env.CAIPE_SLIM_TEAM_SOCKET;
  const turnId = "turn-example";
  const request = new NextRequest(`https://example.test/api/chat/conversations/chat-example/agents?slim_activity=${turnId}`);
  const reviewer = { handle: "reviewer", role: "reviewer", result: "Confirm the next step.", actorCreated: false, receivedFrom: ["summary"] };

  beforeEach(() => {
    process.env.CAIPE_SLIM_TEAM_SOCKET = "/run/example/team.sock";
    mockFeatures.mockResolvedValue({ enabled: true, team: true, activity: true });
    mockSlimActivity.mockResolvedValue({ contributions: [
      { agentId: "agent-summary", handle: "summary", result: "Draft brief", actorCreated: true, receivedFrom: [] },
      { ...reviewer, agentId: "agent-review" },
    ] });
  });

  afterEach(() => {
    if (savedSocket === undefined) delete process.env.CAIPE_SLIM_TEAM_SOCKET;
    else process.env.CAIPE_SLIM_TEAM_SOCKET = savedSocket;
  });

  it("returns actual contributions and incoming handoffs without internal agent IDs", async () => {
    const events = [{ type: "handoff", role: "summarizer", recipient: "reviewer" }];
    mockSlimActivity.mockResolvedValue({ contributions: [{ ...reviewer, agentId: "agent-review" }], events });
    const response = await GET(request, context);
    expect(mockSlimActivity).toHaveBeenCalledWith(conversation._id, "owner", turnId);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ success: true, data: [reviewer], events });
  });

  it("withholds every contribution if the caller loses Use on any participant", async () => {
    mockUse.mockImplementation(async ({ agentId }) =>
      agentId === "agent-summary" ? NextResponse.json({ error: "Denied" }, { status: 403 }) : null);
    const response = await GET(request, context);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Denied" });
  });

  it("only returns live progress to the chat owner", async () => {
    const roster = [{ role: "summarizer", handle: "summary" }, { role: "reviewer", handle: "reviewer" }];
    const handoff = { type: "handoff", role: "summarizer", recipient: "reviewer" };
    const progress = [{ turnId, participantCount: 2, deliveries: 1, live: { teammates: roster, events: [handoff] } }];
    const membership = new NextRequest("https://example.test/api/chat/conversations/chat-example/agents");
    mockSlimActivitySummaries.mockResolvedValue(progress);
    const ownerResponse = await GET(membership, context);
    expect((await ownerResponse.json()).data.slim_activity).toEqual(progress);
    expect(mockSlimActivitySummaries).toHaveBeenCalledWith(conversation._id, expect.objectContaining({ subject: "owner" }), "agent-primary");

    mockSlimActivitySummaries.mockClear();
    mockOwner.mockReturnValue(false);
    const viewerResponse = await GET(membership, context);
    expect((await viewerResponse.json()).data).not.toHaveProperty("slim_activity");
    expect(mockSlimActivitySummaries).not.toHaveBeenCalled();
  });

  it("does not look up contributions for shared viewers", async () => {
    mockOwner.mockReturnValue(false);
    expect((await GET(request, context)).status).toBe(403);
    expect(mockSlimActivity).not.toHaveBeenCalled();
  });
});
