/** @jest-environment node */

import { NextRequest } from "next/server";
import { POST as propose } from "@/app/api/platform/changes/route";
import { GET as read } from "@/app/api/platform/changes/[id]/route";
import { POST as apply } from "@/app/api/platform/changes/[id]/apply/route";
import { POST as cancel } from "@/app/api/platform/changes/[id]/cancel/route";
import { POST as decide } from "@/app/api/platform/helper/bot-prompt-decision/route";
import { POST as inspect } from "@/app/api/platform/resources/inspect/route";
import { ApiError } from "@/lib/api-error";
import { opaqueSecretDigest } from "@/lib/auth/opaque-secret";
import { webUrlSourceId } from "@/lib/ingestion-source-id";
import { requirePlatformCreateAccess, validatePlatformChangeInput } from "@/lib/platform-changes.server";
import { BOT_DIFF_MAX_BYTES, formatBotChangeDiff } from "@/lib/platform-mcp/review";
import { issuePlatformBotChatTicket } from "@/lib/platform-mcp/bot-chat.server";
import { bindPlatformMcpRequestIdentity } from "@/lib/platform-mcp/request-identity.server";
import { requireExpectedPlatformRevision, platformResourceRevision, platformResourceView } from "@/lib/platform-resource-state.server";
import type { Conversation } from "@/types/mongodb";

const mockConfiguredApps = jest.fn();
const mockAgentAccess = jest.fn();
const mockAuth = jest.fn();
const mockMutation = jest.fn();
const mockInsert = jest.fn();
const mockClaim = jest.fn();
const mockCancel = jest.fn();
const mockFindAgent = jest.fn();
const mockFindDatasourceConfigs = jest.fn();
const mockFindProposal = jest.fn();
const mockFindBotProposal = jest.fn();
const mockFindConversation = jest.fn();
const mockInsertBotTicket = jest.fn();
const mockFindModel = jest.fn();
const mockResourceAccess = jest.fn();
const mockAgentRows = jest.fn();
const mockCreate = jest.fn();
const mockWebApply = jest.fn();
const mockWebAccess = jest.fn();
const mockCollectionApply = jest.fn();
const mockCollectionAccess = jest.fn();
const mockGetCollectionResource = jest.fn();
const mockBuiltinTools = jest.fn();
const mockScheduleFlags = { schedulerEnabled: true, schedulerAdminOnly: false };

jest.mock("@/lib/agentic-apps/config", () => ({
  loadConfiguredAgenticApps: () => mockConfiguredApps(),
}));

jest.mock("@/lib/config", () => ({
  getConfig: jest.fn(),
  getServerConfig: () => ({ ragEnabled: true, ...mockScheduleFlags }),
}));

jest.mock("@/app/api/dynamic-agents/builtin-tools/route", () => ({
  GET: (...args: unknown[]) => mockBuiltinTools(...args),
}));

jest.mock("@/lib/api-middleware", () => {
  const { ApiError } = jest.requireActual<typeof import("@/lib/api-error")>("@/lib/api-error");
  return {
    ApiError,
    getAuthFromBearerOrSession: (...args: unknown[]) => mockAuth(...args),
    successResponse: (data: unknown, status = 200) => Response.json({ success: true, data }, { status }),
    withErrorHandler: (handler: (...args: unknown[]) => Promise<Response>) => async (...args: unknown[]) => {
      try {
        return await handler(...args);
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        return Response.json({ error: error.message }, { status: error.statusCode });
      }
    },
  };
});

jest.mock("@/lib/mongodb", () => ({
  isMongoDBConfigured: true,
  getCollection: async (collection: string) => {
    if (collection === "conversations") return { findOne: mockFindConversation };
    if (collection === "platform_mcp_bot_chat_tickets") return { insertOne: mockInsertBotTicket };
    if (collection === "dynamic_agents") return { findOne: mockFindAgent };
    if (collection === "rag_ingestion_sources") return { find: mockFindDatasourceConfigs };
    if (collection === "teams") return { findOne: async () => ({ _id: "example-team" }) };
    if (collection === "llm_models") return { findOne: mockFindModel };
    if (collection === "rag_collections") {
      return { find: () => ({ project: () => ({ toArray: async () => [{ _id: "example-docs" }] }) }) };
    }
    if (collection === "platform_changes") {
      return {
        findOne: mockFindProposal, find: mockFindBotProposal, insertOne: mockInsert,
        updateOne: mockClaim, findOneAndUpdate: mockCancel,
      };
    }
    throw new Error(`Unexpected test collection: ${collection}`);
  },
}));
jest.mock("@/lib/rbac/resource-authz", () => ({
  agentRowPermissionsOrDefault: (rows: Map<string, unknown>, id: string) => rows.get(id) ?? {},
  resolveAgentListPermissions: (...args: unknown[]) => mockAgentRows(...args),
  requireAgentPermission: (...args: unknown[]) => mockAgentAccess(...args),
  requireResourcePermission: (...args: unknown[]) => mockResourceAccess(...args),
  filterResourcesByPermission: async (_session: unknown, rows: unknown[]) => rows,
}));
jest.mock("@/lib/rbac/workflow-config-rebac", () => ({}));
jest.mock("@/lib/rbac/openfga", () => ({}));
jest.mock("@/lib/platform-mcp/rag-web-sources.server", () => ({
  ...jest.requireActual("@/lib/platform-mcp/rag-web-sources.server"),
  createRagWebSource: (...args: unknown[]) => mockWebApply(...args),
  requireRagWebSourceCreateAccess: (...args: unknown[]) => mockWebAccess(...args),
}));
jest.mock("@/lib/platform-mcp/rag-collections.server", () => ({
  ...jest.requireActual("@/lib/platform-mcp/rag-collections.server"),
  applyPlatformRagCollectionMutation: (...args: unknown[]) => mockCollectionApply(...args),
  requirePlatformRagCollectionChangeAccess: (...args: unknown[]) => mockCollectionAccess(...args),
  getWritablePlatformRagCollection: (...args: unknown[]) => mockGetCollectionResource(...args),
}));
jest.mock("@/app/api/dynamic-agents/route", () => ({
  POST: (...args: unknown[]) => mockCreate(...args),
  PUT: (...args: unknown[]) => mockMutation(...args),
}));

const ORIGIN = "https://example.test";
const ROUTE = "/api/platform/changes";
const AGENT = "agent-example";
const SUBJECT = "test-user";
const BOT_DECISION = "/api/platform/helper/bot-prompt-decision";
const CONVERSATION = "test-thread";
const botScope = { surface: "slack" as const, conversation_id: CONVERSATION, agent_id: AGENT };
const sharedScope = { ...botScope, shared: true as const };
const botIdentity = {
  user: { email: "test-user@example.test", name: "Test User", role: "user" },
  session: {
    sub: SUBJECT, authMethod: "bearer" as const, principalType: "oidc_user" as const,
    authorizedParty: "caipe-slack-bot", isAuthorized: true,
  },
};
const initialResource = { _id: AGENT, system_prompt: "Before" };
const update = {
  kind: "agent", operation: "update", resource_id: AGENT,
  changes: { system_prompt: "After" }, reason: "Update example content",
};

let stored: Record<string, unknown>;
let resource: typeof initialResource & Record<string, unknown>;
let allowed: boolean;
let previousEnv: NodeJS.ProcessEnv;

function request(path: string, body?: unknown, headers?: Record<string, string>) {
  return new NextRequest(`${ORIGIN}${path}`, {
    method: body ? "POST" : "GET",
    headers: { origin: ORIGIN, "content-type": "application/json", ...headers },
    ...(body && { body: JSON.stringify(body) }),
  });
}

function context(changeId: string) {
  return { params: Promise.resolve({ id: changeId }) };
}

async function proposeUpdate(body = update) {
  const response = await propose(request(ROUTE, body, { authorization: "Bearer example-token" }));
  expect(response.status).toBe(201);
  return (await response.json()).data;
}

beforeEach(() => {
  jest.resetAllMocks();
  previousEnv = process.env;
  process.env = { ...previousEnv, NEXTAUTH_URL: ORIGIN, CAIPE_PLATFORM_MCP_ENABLED: "true" };
  allowed = true;
  mockConfiguredApps.mockReturnValue([]);
  Object.assign(mockScheduleFlags, { schedulerEnabled: true, schedulerAdminOnly: false });
  resource = { ...initialResource };
  stored = {};
  mockAuth.mockImplementation(async (req: NextRequest) => ({
    ...(req.nextUrl.pathname === BOT_DECISION ? botIdentity : {
    user: { email: "test-user@example.test" },
    session: { sub: SUBJECT, authMethod: req.headers.has("authorization") ? "bearer" : "session" },
    }),
  }));
  mockAgentAccess.mockImplementation(async () => {
    if (!allowed) throw new ApiError("Access denied", 403);
  });
  mockAgentRows.mockResolvedValue({ rows: new Map() });
  mockFindAgent.mockImplementation(async () => resource);
  mockInsert.mockImplementation(async change => { stored = { ...change }; });
  mockFindProposal.mockImplementation(async ({ _id, actor_subject }) =>
    stored._id === _id && stored.actor_subject === actor_subject ? { ...stored } : null);
  mockFindConversation.mockImplementation(async (filter) => {
    if (filter._id !== CONVERSATION || filter.client_type !== "slack") return null;
    return { _id: filter._id, owner_subject: SUBJECT, participants: [{ type: "agent", id: AGENT }],
      metadata: { channel_type: "dm", channel_id: "DEXAMPLE" } };
  });
  mockFindBotProposal.mockImplementation(filter => {
    const scope = stored.bot_review as Record<string, unknown>;
    const matches = stored.actor_subject === filter.actor_subject && scope &&
      Object.entries(filter).filter(([key]) => key.startsWith("bot_review.")).every(([key, value]) => {
        const field = key.slice("bot_review.".length);
        return value && typeof value === "object" && "$exists" in value && value.$exists === false
          ? !Object.hasOwn(scope, field) : scope[field] === value;
      });
    return { limit: () => ({ toArray: async () => matches ? [{ ...stored }] : [] }) };
  });
  mockClaim.mockImplementation(async (filter, mutation) => {
    if (stored.status !== filter.status) return { modifiedCount: 0 };
    Object.assign(stored, mutation.$set);
    return { modifiedCount: 1 };
  });
  mockCancel.mockImplementation(async ({ _id, actor_subject, status }, mutation) => {
    if (stored._id !== _id || stored.actor_subject !== actor_subject || stored.status !== status) return null;
    Object.assign(stored, mutation.$set);
    return { ...stored };
  });
  mockMutation.mockImplementation(async (req: NextRequest) => {
    expect(requireExpectedPlatformRevision(req, "agent", resource)).toBe(true);
    Object.assign(resource, await req.json());
    return Response.json({ success: true, data: resource });
  });
  mockCreate.mockResolvedValue(Response.json({ success: true, data: { _id: "agent-copy" } }));
});

afterEach(() => { process.env = previousEnv; });

it("previews a scoped KB crawl, then keeps the source and ingestion result after approval", async () => {
  const changes = {
    name: "Example docs", url: "https://example.com/docs/", crawl_mode: "recursive", max_pages: 10, max_depth: 2,
  };
  const proposed = await propose(request(ROUTE, {
    kind: "rag_web_source", operation: "create", reason: "Index the documentation", changes,
  }));
  expect(proposed.status).toBe(201);
  const { data } = await proposed.json();
  expect(stored.diff).toMatchObject({
    url: { before: null, after: changes.url }, max_pages: { before: null, after: 10 },
  });
  expect(mockWebApply).not.toHaveBeenCalled();
  mockWebApply.mockResolvedValue({ resource_id: "web-example", ingestion_status: "failed" });
  const approved = await apply(request(`${ROUTE}/${data.change_id}/apply`, { confirmed: true }), context(data.change_id));
  expect(approved.status).toBe(200);
  expect(mockWebAccess).toHaveBeenCalledTimes(2);
  expect(mockWebApply).toHaveBeenCalledWith(expect.any(NextRequest), changes);
  expect((await approved.json()).data).toMatchObject({
    status: "applied", result: { resource_id: "web-example", ingestion_status: "failed" },
  });
});

it.each(["slack", "webex"] as const)("identifies the collection in each private %s review", async (surface) => {
  for (const id of ["primary", "secondary"]) {
    const collection = { _id: id, name: id, source_ids: ["example-source"] };
    mockGetCollectionResource.mockResolvedValue(collection);
    const scoped = request(ROUTE, {
      kind: "rag_collection", operation: "update", resource_id: id, reason: "Remove the source",
      expected_revision: platformResourceRevision("rag_collection", collection), changes: { source_ids: [] },
    });
    bindPlatformMcpRequestIdentity(scoped, { ...botIdentity, botReview: { ...botScope, surface } });
    const response = await propose(scoped);
    expect(response.status).toBe(201);
    const { data } = await response.json();
    expect(data.diff.split("\n")[0]).toBe(`update rag_collection ${id}`);
    expect(data.diff).toContain("example-source");
  }
});

it("requires a changed field and counts the target against the bot review byte limit", () => {
  const target = { operation: "update", kind: "agent", resourceId: AGENT } as const;
  const diff = (after: string) => ({ system_prompt: { before: "", after } });
  expect(formatBotChangeDiff(diff(""), target)).toBeNull();
  const small = formatBotChangeDiff(diff("a"), target)!;
  const fits = "a".repeat(BOT_DIFF_MAX_BYTES - Buffer.byteLength(small) + 1);
  expect(Buffer.byteLength(formatBotChangeDiff(diff(fits), target)!)).toBe(BOT_DIFF_MAX_BYTES);
  expect(formatBotChangeDiff(diff(fits + "é"), target)).toBeNull();
});

it("passes an approved collection update to the canonical PATCH with the inspected revision", async () => {
  const selected = { _id: "example", name: "Example", source_ids: ["existing"], updated_at: "2026-01-01T00:00:00Z" };
  const changes = { source_ids: ["existing", "new-source"] };
  mockGetCollectionResource.mockResolvedValue(selected);
  mockCollectionApply.mockImplementation(async (nested: NextRequest, id: string) => {
    expect(id).toBe(selected._id);
    expect(nested.method).toBe("PATCH");
    expect(requireExpectedPlatformRevision(nested, "rag_collection", selected)).toBe(true);
    expect(await nested.json()).toEqual(changes);
    return Response.json({ success: true, data: { ...selected, ...changes } });
  });
  const proposed = await propose(request(ROUTE, {
    kind: "rag_collection", operation: "update", resource_id: "example", reason: "Include the new source",
    expected_revision: platformResourceRevision("rag_collection", selected), changes,
  }));
  expect(proposed.status).toBe(201);
  const { data } = await proposed.json();
  expect(mockCollectionApply).not.toHaveBeenCalled();
  const approved = await apply(request(`${ROUTE}/${data.change_id}/apply`, { confirmed: true }), context(data.change_id));
  expect(approved.status).toBe(200);
  expect(mockCollectionAccess).toHaveBeenCalledTimes(2);
  expect(mockCollectionApply).toHaveBeenCalledTimes(1);
});

it("reports a registry miss separately from generic agent creation failures", async () => {
  mockFindModel.mockResolvedValue(null);
  const session = { sub: SUBJECT };
  const changes = { owner_team_slug: "example-team", model: { id: "example-model", provider: "example-provider" } };

  await expect(requirePlatformCreateAccess("agent", session, changes)).rejects.toMatchObject({
    statusCode: 400,
    code: "PLATFORM_MODEL_UNAVAILABLE",
  });
  expect(mockResourceAccess).toHaveBeenCalledWith(session, { type: "team", id: "example-team", action: "use" });
  expect(mockFindModel).toHaveBeenCalledWith(
    { model_id: "example-model", provider: "example-provider" },
    { projection: { _id: 1 } },
  );
});

it("writes once, through the canonical route, after same-origin browser approval", async () => {
  const proposal = await proposeUpdate();
  expect(proposal.diff).toBeUndefined();
  expect(proposal.review).toMatchObject({
    kind: "agent", operation: "update", diff: { system_prompt: { before: "Before", after: "After" } },
  });
  expect(mockAuth).toHaveBeenCalledWith(expect.any(NextRequest), { strictOidcBearer: true });
  expect(mockMutation).not.toHaveBeenCalled();
  const reviewPath = `${ROUTE}/${proposal.change_id}`;
  const path = `${reviewPath}/apply`;
  const params = context(proposal.change_id);
  const external = await read(request(reviewPath, undefined, { authorization: "Bearer example-token" }), params);
  expect((await external.json()).data.diff).toBeUndefined();
  const browser = await read(request(reviewPath), params);
  expect((await browser.json()).data.diff).toEqual({ system_prompt: { before: "Before", after: "After" } });
  expect((await apply(request(path, { confirmed: true }, { authorization: "Bearer example-token" }), params)).status).toBe(403);
  expect((await apply(request(path, { confirmed: true }, { origin: "https://other.example.test" }), params)).status).toBe(403);
  expect((await apply(request(path, { confirmed: false }), params)).status).toBe(400);
  expect(mockMutation).not.toHaveBeenCalled();

  const result = await apply(request(path, { confirmed: true }), params);
  expect(result.status).toBe(200);
  expect((await result.json()).data).toMatchObject({ status: "applied", applied_now: true, result: { resource_id: AGENT } });
  expect(resource.system_prompt).toBe("After");
  const replay = await apply(request(path, { confirmed: true }), params);
  expect(replay.status).toBe(200);
  expect((await replay.json()).data).not.toHaveProperty("applied_now");
  expect(mockMutation).toHaveBeenCalledTimes(1);
});

it("shows the exact bot diff and binds approval to the linked caller and original private thread", async () => {
  resource.system_prompt = "Before\r\nKeep \\u202e";
  const scoped = request(ROUTE, { ...update, expected_revision: platformResourceRevision("agent", resource),
    changes: { system_prompt: "After\nKeep \\u202e" } });
  bindPlatformMcpRequestIdentity(scoped, { ...botIdentity, botReview: botScope });
  const proposed = await propose(scoped);
  expect(proposed.status).toBe(201);
  const { data } = await proposed.json();
  expect(data.diff).toContain("-Before\\u000d\n+After\n Keep \\\\u202e");
  expect(data.confirmation_code).toMatch(/^[a-f0-9]{12}$/);
  expect(data).not.toHaveProperty("slack_buttons");
  expect(stored.bot_review).toEqual({ ...botScope, code_hash: opaqueSecretDigest(data.confirmation_code), resume_turn: true });
  expect(JSON.stringify(stored)).not.toContain(data.confirmation_code);
  const path = `${ROUTE}/${data.change_id}`;
  expect((await apply(request(`${path}/apply`, { confirmed: true }), context(data.change_id))).status).toBe(403);
  const input = { ...botScope, confirmation_code: data.confirmation_code, decision: "approve" };
  const bearer = { authorization: "Bearer linked-user-token" };
  expect((await decide(request(BOT_DECISION, input))).status).toBe(401);
  mockAuth.mockResolvedValueOnce({ ...botIdentity, session: { ...botIdentity.session, sub: "other-user" } });
  expect((await decide(request(BOT_DECISION, input, bearer))).status).toBe(404);
  expect((await decide(request(BOT_DECISION, { ...input, conversation_id: "other-thread" }, bearer))).status).toBe(404);
  expect(mockMutation).not.toHaveBeenCalled();
  const approved = await decide(request(BOT_DECISION, input, bearer));
  expect(approved.status).toBe(200);
  expect((await approved.json()).data).toEqual({ status: "applied", resume: { change_id: data.change_id, agent_id: AGENT } });
  const originalThread = request(path);
  bindPlatformMcpRequestIdentity(originalThread, { ...botIdentity, botReview: botScope });
  expect((await (await read(originalThread, context(data.change_id))).json()).data.status).toBe("applied");
  const otherThread = request(path);
  bindPlatformMcpRequestIdentity(otherThread, {
    ...botIdentity, botReview: { ...botScope, conversation_id: "other-thread" },
  });
  expect((await read(otherThread, context(data.change_id))).status).toBe(404);
  const replay = await decide(request(BOT_DECISION, input, bearer));
  expect(replay.status).toBe(200);
  expect((await replay.json()).data).toEqual({ status: "applied", resume: { change_id: data.change_id, agent_id: AGENT } });
  expect(mockMutation).toHaveBeenCalledTimes(1);
  expect(resource.system_prompt).toBe("After\nKeep \\u202e");
});

it("discovers built-in toggles and reviews only the requested tool settings", async () => {
  resource.builtin_tools = { example_tool: { enabled: false, other_option: "example" }, other_tool: { enabled: true } };
  mockBuiltinTools.mockImplementation(() => Response.json({ success: true, data: { tools: [
    { id: "example_tool", name: "Example tool", enabled_by_default: false },
    { id: "other_tool", name: "Other tool", enabled_by_default: false },
  ] } }));
  mockAgentRows.mockResolvedValue({ rows: new Map([[AGENT, { can_manage: true, can_write: true }]]) });
  const view = await inspect(request("/api/platform/resources/inspect", {
    kind: "agent", resource_id: AGENT, include_tool_settings: true,
  }));
  const { data } = await view.json();
  expect(data.builtin_tools).toEqual([
    { id: "example_tool", name: "Example tool", enabled: false, enabled_by_default: false },
    { id: "other_tool", name: "Other tool", enabled: true, enabled_by_default: false },
  ]);
  expect(data.editable_fields).toEqual(expect.arrayContaining(["builtin_tools", "subagents"]));
  expect(data.resource).not.toHaveProperty("builtin_tools");
  const toggle = { ...update, expected_revision: data.revision, changes: { builtin_tools: {
    example_tool: { enabled: true },
  } } };
  expect((await propose(request(ROUTE, { ...toggle, changes: { builtin_tools: { unknown_tool: { enabled: true } } } }))).status)
    .toBe(400);
  expect((await propose(request(ROUTE, { ...toggle, expected_revision: undefined }))).status).toBe(400);
  const response = await propose(request(ROUTE, toggle));
  expect(response.status).toBe(201);
  const { data: proposal } = await response.json();
  expect(proposal.review.diff).toEqual({ builtin_tools: {
    before: { example_tool: { enabled: false } },
    after: { example_tool: { enabled: true } },
  } });
  expect(mockMutation).not.toHaveBeenCalled();
  const applied = await apply(request(`${ROUTE}/${proposal.change_id}/apply`, { confirmed: true }), context(proposal.change_id));
  expect(applied.status).toBe(200);
  expect(mockMutation).toHaveBeenCalledTimes(1);
});

it("enforces disabled and admin-only scheduling before preparing a change", async () => {
  const schedule = { agent_id: AGENT };
  const session = { sub: SUBJECT, role: "user" };
  mockScheduleFlags.schedulerEnabled = false;
  await expect(requirePlatformCreateAccess("schedule", session, schedule))
    .rejects.toMatchObject({ code: "SCHEDULES_DISABLED" });
  mockScheduleFlags.schedulerEnabled = true;
  mockScheduleFlags.schedulerAdminOnly = true;
  await expect(requirePlatformCreateAccess("schedule", session, schedule))
    .rejects.toMatchObject({ code: "SCHEDULES_ADMIN_ONLY" });
  expect(mockAgentAccess).not.toHaveBeenCalled();
  await expect(requirePlatformCreateAccess("schedule", { ...session, role: "admin" }, schedule)).resolves.toBeUndefined();
});

it("checks subagent access before review and rechecks it before applying", async () => {
  const child = { _id: "agent-delegate", name: "Delegate", visibility: "team" };
  resource.visibility = "team";
  mockFindAgent.mockImplementation(async filter => filter._id?.$eq === child._id ? child : resource);
  let canUse = false;
  mockAgentAccess.mockImplementation(async (_session, id, action) => {
    if (id === child._id && action === "use" && !canUse) throw new ApiError("Access denied", 403);
  });
  const input = { ...update, changes: { subagents: [{ agent_id: child._id, name: "delegate", description: "Handle delegated tasks" }] } };
  expect((await propose(request(ROUTE, input))).status).toBe(403);
  expect(mockInsert).not.toHaveBeenCalled();

  canUse = true;
  const prepared = await propose(request(ROUTE, input));
  expect(prepared.status).toBe(201);
  const { data } = await prepared.json();
  canUse = false;
  const response = await apply(request(`${ROUTE}/${data.change_id}/apply`, { confirmed: true }), context(data.change_id));
  expect(response.status).toBe(403);
  expect(mockMutation).not.toHaveBeenCalled();
});

it("limits Slack buttons to the agent owner and binds decisions to the original thread", async () => {
  resource.owner_subject = SUBJECT;
  resource.enabled = true;
  mockFindConversation.mockResolvedValue({ _id: CONVERSATION, participants: [{ type: "agent", id: AGENT }],
    metadata: { channel_id: "CEXAMPLE", thread_ts: "123.400000" } });
  const inspected = request("/api/platform/resources/inspect", { kind: "agent", resource_id: AGENT });
  bindPlatformMcpRequestIdentity(inspected, { ...botIdentity, botReview: sharedScope });
  const { data: config } = await (await inspect(inspected)).json();
  expect(config.resource).toEqual({ enabled: true });
  const scoped = request(ROUTE, { ...update, changes: { enabled: false }, expected_revision: config.revision });
  bindPlatformMcpRequestIdentity(scoped, { ...botIdentity, botReview: sharedScope });
  const proposed = await propose(scoped);
  expect(proposed.status).toBe(201);
  const { data } = await proposed.json();
  expect(data).toMatchObject({ diff: expect.stringContaining("-true\n+false"), shared: true, slack_buttons: true });
  expect(mockMutation).not.toHaveBeenCalled();

  const approval = { surface: "slack", conversation_id: CONVERSATION,
    confirmation_code: data.confirmation_code, decision: "approve",
    slack_thread: { channel_id: "CEXAMPLE", thread_ts: "123.400000" } };
  const bearer = { authorization: "Bearer linked-user-token" };
  expect((await decide(request(BOT_DECISION, {
    ...approval, slack_thread: { ...approval.slack_thread, thread_ts: "124.400000" },
  }, bearer))).status).toBe(403);
  mockAuth.mockResolvedValueOnce({ ...botIdentity, session: { ...botIdentity.session, sub: "other-user" } });
  expect((await decide(request(BOT_DECISION, approval, bearer))).status).toBe(403);
  resource.owner_subject = "new-owner";
  expect((await decide(request(BOT_DECISION, approval, bearer))).status).toBe(403);
  expect(mockMutation).not.toHaveBeenCalled();
  resource.owner_subject = SUBJECT;
  // Pending proposals must satisfy the current shared-review policy at approval.
  const originalChanges = stored.changes;
  stored.changes = { enabled: false, subagents: [] };
  expect((await decide(request(BOT_DECISION, approval, bearer))).status).toBe(403);
  expect(mockClaim).not.toHaveBeenCalled();
  stored.changes = originalChanges;
  const saved = await decide(request(BOT_DECISION, approval, bearer));
  expect(saved.status).toBe(200);
  expect((await saved.json()).data).not.toHaveProperty("resume");
  expect((await decide(request(BOT_DECISION, approval, bearer))).status).toBe(200);
  expect(resource.enabled).toBe(false);
  expect(mockMutation).toHaveBeenCalledTimes(1);
});

it.each([null, "", "   ", 42])("rejects an invalid prompt %p before review", async (system_prompt) => {
  const response = await propose(request(ROUTE, { ...update, changes: { system_prompt } }));
  expect(response.status).toBe(400);
  expect(mockMutation).not.toHaveBeenCalled();
});

it.each(["slack", "webex"] as const)("keeps saved prompts and knowledge selections out of shared %s reviews", async (surface) => {
  resource.owner_subject = SUBJECT;
  resource.system_prompt = "Existing private instructions";
  const scope = { ...sharedScope, surface };
  const scopedRequest = (changes: Record<string, unknown>, append?: true) => {
    const scoped = request(ROUTE, { ...update, changes, expected_revision: platformResourceRevision("agent", resource) });
    bindPlatformMcpRequestIdentity(scoped, { ...botIdentity, botReview: scope, ...(append && { sharedPromptAppend: true }) });
    return scoped;
  };

  resource.enabled = true;
  resource.subagents = [{ agent_id: "private-delegate", name: "Delegate", description: "Private instructions" }];
  for (const changes of [
    { system_prompt: "Replacement" }, { datasource_ids: null }, { rag_collection_ids: ["example-docs"] },
    { subagents: [] }, { enabled: false, subagents: [] },
  ]) {
    const declined = await propose(scopedRequest(changes));
    expect(declined.status).toBe(403);
    expect(await declined.text()).toContain("Use a direct message");
  }
  expect(mockInsert).not.toHaveBeenCalled();

  const proposal = await propose(scopedRequest({ system_prompt: `${resource.system_prompt}\n\nCite your sources.` }, true));
  expect(proposal.status).toBe(201);
  const { data } = await proposal.json();
  expect(data.diff).toContain("+Cite your sources.");
  expect(data.diff).not.toContain(resource.system_prompt);
  const status = request(`${ROUTE}/${data.change_id}`);
  bindPlatformMcpRequestIdentity(status, { ...botIdentity, botReview: scope });
  const result = await read(status, context(data.change_id));
  expect(result.status).toBe(200);
  const { data: saved } = await result.json();
  expect(saved).toMatchObject({ status: "pending", change_id: data.change_id });
  expect(JSON.stringify(saved)).not.toContain(resource.system_prompt);
});

it("permits empty collection creation in shared chat but keeps membership and existing details private", async () => {
  resource.owner_subject = SUBJECT;
  const collection = { _id: "primary", name: "Private name", source_ids: ["example-source"] };
  mockGetCollectionResource.mockResolvedValue(collection);
  const review = (input: Record<string, unknown>) => {
    const scoped = request(ROUTE, { kind: "rag_collection", reason: "Prepare a collection", ...input });
    bindPlatformMcpRequestIdentity(scoped, { ...botIdentity, botReview: sharedScope });
    return propose(scoped);
  };
  expect((await review({ operation: "create", changes: { name: "Primary", source_ids: ["example-source"] } })).status).toBe(403);
  expect((await review({
    operation: "update", resource_id: collection._id, expected_revision: platformResourceRevision("rag_collection", collection),
    changes: { name: "New name" },
  })).status).toBe(403);
  expect(mockInsert).not.toHaveBeenCalled();
  const created = await review({ operation: "create", changes: { name: "Primary" } });
  expect(created.status).toBe(201);
  expect((await created.json()).data.diff).toContain("create rag_collection");
});

it.each(["browser", "direct bot"])("shows effective knowledge scope and exact collection selections in a %s review", async (surface) => {
  resource.datasource_ids = [];
  resource.owner_subject = SUBJECT;
  const scopedRequest = (changes: Record<string, unknown>) => {
    const scoped = request(ROUTE, { ...update, changes, expected_revision: platformResourceRevision("agent", resource) });
    if (surface === "direct bot") bindPlatformMcpRequestIdentity(scoped, { ...botIdentity, botReview: botScope });
    return scoped;
  };
  const cleared = await propose(scopedRequest({ datasource_ids: null }));
  expect(cleared.status).toBe(201);
  const { data } = await cleared.json();
  const preview = JSON.stringify(data.review?.diff ?? data.diff);
  expect(preview).toContain("No indexed sources");
  expect(preview).toContain("All sources the caller can search (no agent restriction)");

  resource.rag_collection_ids = ["previous-example-docs"];
  resource.allowed_tools = { "knowledge-base": true };
  const replaced = await propose(scopedRequest({ rag_collection_ids: ["example-docs"] }));
  expect(replaced.status).toBe(201);
  const { data: replacement } = await replaced.json();
  if (surface === "direct bot") {
    expect(replacement.diff).toContain('-  "previous-example-docs"\n+  "example-docs"');
  } else {
    expect(replacement.review.diff.rag_collection_ids).toEqual({ before: ["previous-example-docs"], after: ["example-docs"] });
  }
});

it("only admits the agent owner on a linked shared-channel mention", async () => {
  const conversation = {
    _id: CONVERSATION, client_type: "slack", owner_subject: "thread-starter",
    participants: [{ type: "agent", id: AGENT }], metadata: { channel_id: "CEXAMPLE", thread_ts: "123.4" },
  } as Conversation;
  const auth = { subject: SUBJECT, bearerToken: "linked-user-token", authenticatedUser: botIdentity };
  const turn = { agent_id: AGENT, client_context: { source: "slack", channel_type: "channel", interaction_type: "mention" } };
  const stream = request("/api/v1/chat/stream/start", turn);
  mockAuth.mockResolvedValue(botIdentity);
  resource.owner_subject = "other-owner";
  expect(await issuePlatformBotChatTicket(stream, auth, conversation, turn)).toBeUndefined();
  resource.owner_subject = SUBJECT;
  expect(await issuePlatformBotChatTicket(stream, auth, conversation, {
    ...turn, client_context: { ...turn.client_context, interaction_type: "ambient" },
  })).toBeUndefined();
  expect(await issuePlatformBotChatTicket(stream, auth, conversation, turn)).toMatch(/^[a-f0-9]{64}$/);
  expect(mockInsertBotTicket).toHaveBeenCalledTimes(1);
  expect(mockInsertBotTicket).toHaveBeenCalledWith(expect.objectContaining({ ...sharedScope, subject: SUBJECT }));
});

it("requires the app role to preview, retrieve and apply agent changes even with write and manage access", async () => {
  mockConfiguredApps.mockReturnValue([{
    installation: { appId: "example", installed: true, enabled: true },
    manifest: {
      id: "example", displayName: "Example", ui: { assistant: { agentId: AGENT } },
      access: { requiredRoles: ["example-editor"] },
    },
  }]);
  resource.system_prompt = "App-only instructions";
  const denied = await propose(request(ROUTE, update));
  expect(denied.status).toBe(404);
  expect(await denied.text()).not.toContain(resource.system_prompt);
  expect(mockInsert).not.toHaveBeenCalled();

  mockAuth.mockResolvedValueOnce({
    user: botIdentity.user, session: { sub: SUBJECT, authMethod: "session", roles: ["example-editor"] },
  });
  const { change_id: id } = await proposeUpdate();
  const path = `${ROUTE}/${id}`;
  const hidden = await read(request(path), context(id));
  expect(hidden.status).toBe(404);
  expect(await hidden.text()).not.toContain(resource.system_prompt);
  const rejected = await apply(request(`${path}/apply`, { confirmed: true }), context(id));
  expect(rejected.status).toBe(404);
  expect(await rejected.text()).not.toContain(resource.system_prompt);
  expect(mockClaim).not.toHaveBeenCalled();
  expect(mockMutation).not.toHaveBeenCalled();
});

it("blocks proposal reads and approval after permissions or ownership change", async () => {
  const { change_id: changeId } = await proposeUpdate();
  const path = `${ROUTE}/${changeId}`;
  mockAuth.mockResolvedValueOnce({
    user: { email: "other@example.test" }, session: { sub: "other-user", authMethod: "session" },
  });
  expect((await read(request(path), context(changeId))).status).toBe(404);
  allowed = false;
  expect((await read(request(path), context(changeId))).status).toBe(403);
  expect((await apply(request(`${path}/apply`, { confirmed: true }), context(changeId))).status).toBe(403);
  const result = await cancel(request(`${path}/cancel`, {}), context(changeId));
  expect((await result.json()).data).toEqual({ change_id: changeId, status: "cancelled" });
  expect(mockMutation).not.toHaveBeenCalled();
});

it("does not return prior diffs on applied replay after revocation", async () => {
  const { change_id: changeId } = await proposeUpdate();
  const path = `${ROUTE}/${changeId}/apply`;
  expect((await apply(request(path, { confirmed: true }), context(changeId))).status).toBe(200);
  allowed = false;
  const response = await apply(request(path, { confirmed: true }), context(changeId));
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ error: "Access denied" });
  expect(mockMutation).toHaveBeenCalledTimes(1);
});

it("rejects stale changes before invoking the canonical mutation", async () => {
  const { change_id: changeId } = await proposeUpdate();
  resource.system_prompt = "Concurrent update";
  const response = await apply(request(`${ROUTE}/${changeId}/apply`, { confirmed: true }), context(changeId));
  expect(response.status).toBe(409);
  expect(mockMutation).not.toHaveBeenCalled();
});

it.each(["owner_id", "owner_team_slug", "visibility", "shared_with_teams", "credential_sources"])(
  "rejects control-plane authority field %s",
  async (field) => {
    expect((await propose(request(ROUTE, { ...update, changes: { [field]: "example" } }))).status).toBe(400);
    expect(mockInsert).not.toHaveBeenCalled();
  },
);

it("rejects quoted credentials in prompt text before storing a proposal", async () => {
  const payload = JSON.stringify({ password: 'example"value', "x-auth-token": "example-token" });
  const response = await propose(request(ROUTE, { ...update, changes: { system_prompt: `Example: ${payload}` } }));
  expect(response.status).toBe(400);
  expect(mockInsert).not.toHaveBeenCalled();
});

it("redacts credential assignments and refuses incomplete diffs", async () => {
  const secret = "Use access_token=example-private-value";
  expect((await propose(request(ROUTE, { ...update, changes: { system_prompt: secret } }))).status).toBe(400);
  resource.system_prompt = secret;
  expect(platformResourceView("agent", { ...resource, owner_id: "owner@example.test" })).toEqual({
    system_prompt: "Use access_token=[redacted]",
  });
  expect((await propose(request(ROUTE, update))).status).toBe(409);
  expect(mockInsert).not.toHaveBeenCalled();
});

it("inspects a deployment agent with read access and keeps its configured prompt read-only", async () => {
  resource = {
    ...resource, config_driven: true, system_prompt: "Read the runbook. password=example-secret",
    model_id: "example-model", model_provider: "example-provider", owner_id: "other@example.test",
    allowed_tools: { "example-server": true },
  };
  mockAgentAccess.mockImplementation(async (_session, _id, action) => {
    if (action !== "read") throw new ApiError("Access denied", 403);
  });
  const resourceRequest = () => request("/api/platform/resources/inspect", { kind: "agent", resource_id: AGENT });
  const response = await inspect(resourceRequest(), undefined);
  expect(response.status).toBe(200);
  const { data } = await response.json();
  expect(data).toMatchObject({
    configuration_source: "deployment", access: "read_only", editable: false,
    editor_path: `/dynamic-agents?tab=agents&agent=${AGENT}&step=instructions`,
    resource: {
      system_prompt: "Read the runbook. password=[redacted]",
      model: { id: "example-model", provider: "example-provider" },
    },
  });
  expect(data.resource).not.toHaveProperty("owner_id");
  expect(data.resource).not.toHaveProperty("allowed_tools");
  expect(mockAgentAccess.mock.calls[0][2]).toBe("read");
  expect((await propose(request(ROUTE, update))).status).toBe(403);
  mockAgentAccess.mockRejectedValueOnce(new ApiError("Access denied", 403));
  expect((await inspect(resourceRequest(), undefined)).status).toBe(404);
  expect(mockInsert).not.toHaveBeenCalled();
});

it("screens legacy web datasource IDs after authorizing agent inspection", async () => {
  const publicUrl = "https://example.com/docs/";
  const legacyUrl = "https://example.org/docs?access_token=example";
  const publicId = webUrlSourceId(publicUrl);
  const legacyId = webUrlSourceId(legacyUrl);
  const missingId = webUrlSourceId("https://example.org/older-docs/");
  resource.datasource_ids = ["source-example", publicId, legacyId, missingId];
  mockFindDatasourceConfigs.mockReturnValue({
    project: () => ({ toArray: async () => [
      { source_id: publicId, url: publicUrl },
      { source_id: legacyId, url: legacyUrl },
    ] }),
  });

  const resourceRequest = () => request("/api/platform/resources/inspect", { kind: "agent", resource_id: AGENT });
  const response = await inspect(resourceRequest(), undefined);
  expect(response.status).toBe(200);
  const { data } = await response.json();
  expect(data.resource.datasource_ids).toEqual(["source-example", publicId]);
  expect(mockFindDatasourceConfigs).toHaveBeenCalledWith({
    source_id: { $in: [publicId, legacyId, missingId] }, source_type: "web_url",
  });

  mockFindDatasourceConfigs.mockClear();
  allowed = false;
  expect((await inspect(resourceRequest(), undefined)).status).toBe(404);
  expect(mockFindDatasourceConfigs).not.toHaveBeenCalled();
});

const clone = {
  kind: "agent", operation: "create", clone_from_agent_id: AGENT, reason: "Adapt the runbook prompt",
  changes: { name: "Example Copy", owner_team_slug: "example-team" },
};

async function proposeClone() {
  resource = {
    ...resource, config_driven: true, description: "Help with the runbook.", rag_collection_ids: ["example-docs"],
    model: { id: "example-model", provider: "example-provider", secret: "excluded" },
    owner_team_slug: "source-team", shared_with_teams: ["source-audience"], allowed_tools: { "example-server": true },
  };
  mockFindModel.mockResolvedValue({ _id: "example-model-ref" });
  const response = await propose(request(ROUTE, clone));
  expect(response.status).toBe(201);
  return (await response.json()).data.change_id as string;
}

it("copies the readable source into a separately owned agent only after browser review", async () => {
  const id = await proposeClone();
  const path = `${ROUTE}/${id}`;
  const review = await read(request(path), context(id));
  const { data } = await review.json();
  expect(data.clone_from_agent_id).toBe(AGENT);
  expect(data.diff).toMatchObject({
    name: { after: clone.changes.name },
    owner_team_slug: { after: "example-team" },
    system_prompt: { after: "Before" },
    rag_collection_ids: { after: ["example-docs"] },
    model: { after: { id: "example-model", provider: "example-provider" } },
  });
  for (const field of ["allowed_tools", "shared_with_teams", "config_driven", "visibility"]) {
    expect(data.diff).not.toHaveProperty(field);
  }
  expect(JSON.stringify(data)).not.toContain("source-audience");
  expect(mockCreate).not.toHaveBeenCalled();
  const approved = await apply(request(`${path}/apply`, { confirmed: true }), context(id));
  expect((await approved.json()).data.result.resource_id).toBe("agent-copy");
  const canonical = mockCreate.mock.calls[0][0] as NextRequest;
  expect(canonical.method).toBe("POST");
  expect(await canonical.json()).toEqual({
    name: "Example Copy", description: "Help with the runbook.", owner_team_slug: "example-team",
    system_prompt: "Before", rag_collection_ids: ["example-docs"], model: { id: "example-model", provider: "example-provider" },
  });
  expect(mockMutation).not.toHaveBeenCalled();
});

it("rechecks source read access and source revision before copy approval", async () => {
  const id = await proposeClone();
  const path = `${ROUTE}/${id}`;
  allowed = false;
  expect((await read(request(path), context(id))).status).toBe(404);
  expect((await apply(request(`${path}/apply`, { confirmed: true }), context(id))).status).toBe(404);
  allowed = true;
  resource.system_prompt = "Source updated";
  expect((await apply(request(`${path}/apply`, { confirmed: true }), context(id))).status).toBe(409);
  expect(mockCreate).not.toHaveBeenCalled();
});

it("requires an explicit owner team and rejects user-only visibility for agent copies", async () => {
  const fields = { name: "Example Copy" };
  const missing = await propose(request(ROUTE, { ...clone, changes: fields }));
  expect(await missing.json()).toEqual({ error: "Choose an eligible owner team before proposing a new agent." });
  const privateCopy = await propose(request(ROUTE, { ...clone, changes: { ...fields, visibility: "private" } }));
  expect(await privateCopy.json()).toEqual({ error: "New agents are team-owned in this flow. User-only visibility is unavailable." });
  expect(mockInsert).not.toHaveBeenCalled();
});

it("identifies invalid model input and shows the requested replacement model in a corrected clone diff", async () => {
  const invalid = { ...clone, changes: { ...clone.changes, model: "Example Alternate" } };
  expect(() => validatePlatformChangeInput(invalid)).toThrow(expect.objectContaining({
    code: "PLATFORM_AGENT_MODEL_FIELDS", statusCode: 400,
  }));
  expect((await propose(request(ROUTE, invalid))).status).toBe(400);
  expect(mockInsert).not.toHaveBeenCalled();

  resource = {
    ...resource, config_driven: true, model: { id: "example-primary", provider: "example-provider" },
  };
  mockFindModel.mockResolvedValue({ _id: "example-model-ref" });
  const model = { id: "example-alternate", provider: "example-provider" };
  const response = await propose(request(ROUTE, { ...clone, changes: { ...clone.changes, model } }));
  expect(response.status).toBe(201);
  expect((await response.json()).data).toMatchObject({
    status: "pending", review: { diff: { model: { before: null, after: model } } },
  });
  expect(mockCreate).not.toHaveBeenCalled();
});

it.each(["owner_team", "owner_team_id"])("provides the supported clone owner field when given %s", async (field) => {
  const invalid = { ...clone, changes: { name: clone.changes.name, [field]: "example-team" } };
  expect(() => validatePlatformChangeInput(invalid)).toThrow(expect.objectContaining({
    code: "PLATFORM_AGENT_TEAM_FIELD", statusCode: 400,
  }));
  const rejected = await propose(request(ROUTE, invalid));
  expect(rejected.status).toBe(400);
  expect(await rejected.json()).toEqual({ error: "Set changes.owner_team_slug to the slug of an eligible owner team." });
  expect(mockInsert).not.toHaveBeenCalled();
});

it("does not duplicate any source prompt with credential values", async () => {
  resource = {
    ...resource, system_prompt: "Use password=example-secret", model: { id: "example-model", provider: "example-provider" },
  };
  const response = await propose(request(ROUTE, clone));
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: "Platform changes cannot contain credentials or secrets" });
  expect(mockInsert).not.toHaveBeenCalled();
});

it("does not use source permissions to create a copy for an unavailable owner team", async () => {
  resource.model = { id: "example-model", provider: "example-provider" };
  mockFindModel.mockResolvedValue({ _id: "example-model-ref" });
  mockResourceAccess.mockRejectedValueOnce(new ApiError("Owner team access denied", 403));
  const response = await propose(request(ROUTE, clone));
  expect(response.status).toBe(403);
  expect(mockResourceAccess).toHaveBeenCalledWith(expect.objectContaining({ sub: SUBJECT }), {
    type: "team", id: "example-team", action: "use",
  });
  expect(mockInsert).not.toHaveBeenCalled();
  expect(mockCreate).not.toHaveBeenCalled();
});

it("rejects service identities and malformed bearer headers", async () => {
  mockAuth.mockResolvedValueOnce({
    user: { email: "example-bot@example.test" },
    session: { sub: "test-bot", authMethod: "bearer", isServiceAccount: true },
  });
  expect((await propose(request(ROUTE, update, { authorization: "Bearer example-token" }))).status).toBe(403);
  expect((await propose(request(ROUTE, update, { authorization: "Bearer malformed value" }))).status).toBe(401);
  expect(mockAuth).toHaveBeenCalledTimes(1);
  expect(mockInsert).not.toHaveBeenCalled();
});

it.each(["token", "auth_token", "authToken", "client_key", "webhook_url", "access_key", "id_token"])(
  "screens serialized %s during inspection",
  async key => {
    resource.system_prompt = JSON.stringify({ [key]: "synthetic-marker" });
    const response = await inspect(request("/api/platform/resources/inspect", { kind: "agent", resource_id: AGENT }));
    expect(response.status).toBe(200);
    expect((await response.json()).data.resource.system_prompt).toBe(JSON.stringify({ [key]: "[redacted]" }));
  },
);

it.each([
  JSON.stringify({ token: "synthetic-marker" }),
  JSON.stringify({ auth_token: "synthetic-marker" }),
  JSON.stringify({ message: JSON.stringify({ password: "synthetic-marker" }) }),
])("blocks serialized credentials before proposal insertion (%#)", async text => {
  const response = await propose(request(ROUTE, { ...update, changes: { system_prompt: text } }));
  expect(response.status).toBe(400);
  expect(mockInsert).not.toHaveBeenCalled();
});
