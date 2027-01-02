/** @jest-environment node */
import { NextRequest } from "next/server";

import { GET as metadata } from "@/app/.well-known/oauth-protected-resource/api/mcp/route";
import { POST as internalPost } from "@/app/api/platform/helper/mcp/route";
import { ApiError } from "@/lib/api-error";
import { opaqueSecretDigest } from "@/lib/auth/opaque-secret";
import { platformMcpRequestIdentity } from "@/lib/platform-mcp/request-identity.server";
import { platformResourceRevision } from "@/lib/platform-resource-state.server";

import { GET, POST } from "../route";

const getAuth = jest.fn();
const propose = jest.fn();
const inspectResource = jest.fn();
const findTicket = jest.fn();
const readAgent = jest.fn();
jest.mock("@/lib/mongodb", () => ({
  getCollection: async () => ({ findOne: findTicket }),
}));
jest.mock("@/lib/api-middleware", () => ({
  getAuthFromBearerOrSession: (...args: unknown[]) => getAuth(...args),
}));
jest.mock("@/lib/dynamic-agent-config.server", () => ({
  readDynamicAgentConfig: (...args: unknown[]) => readAgent(...args),
}));
jest.mock("@/lib/rbac/resource-authz", () => ({ requireAgentPermission: jest.fn() }));
jest.mock("@/app/api/platform/changes/route", () => ({
  POST: (request: unknown) => propose(request),
}));
jest.mock("@/app/api/platform/resources/inspect/route", () => ({
  POST: (request: unknown) => inspectResource(request),
}));
jest.mock("@/app/api/platform/changes/[id]/route", () => ({ GET: jest.fn() }));
jest.mock("@/app/api/platform/resources/list/route", () => ({ POST: jest.fn() }));

function request(body: unknown, options: { token?: string; origin?: string; protocol?: string; ticket?: string } = {}) {
  const headers = new Headers({ "Content-Type": "application/json", Accept: "application/json, text/event-stream" });
  if (options.token !== "") headers.set("Authorization", `Bearer ${options.token ?? "platform-jwt"}`);
  if (options.origin) headers.set("Origin", options.origin);
  if (options.protocol) headers.set("MCP-Protocol-Version", options.protocol);
  if (options.ticket) headers.set("X-Caipe-Platform-Bot-Chat", options.ticket);
  return new NextRequest("http://private-service/api/mcp", { method: "POST", headers, body: JSON.stringify(body) });
}

const rpc = (method: string, params?: unknown) => ({ jsonrpc: "2.0", id: 1, method, params });

describe("Platform MCP transport", () => {
  const env = process.env;

  beforeEach(() => {
    jest.resetAllMocks();
    process.env = {
      ...env,
      CAIPE_PLATFORM_MCP_ENABLED: "true",
      CAIPE_PLATFORM_MCP_OAUTH_ENABLED: "true",
      NEXTAUTH_URL: "https://caipe.example.com",
      OIDC_ISSUER: "https://login.example.com/realms/example",
      OIDC_CLIENT_ID: "example-ui",
      CAIPE_UNSAFE_RBAC_BYPASS: "false",
    };
    getAuth.mockResolvedValue({
      user: { email: "user@example.com", name: "Test User", role: "user" },
      session: { authMethod: "bearer", principalType: "oidc_user", sub: "test-user", authorizedParty: "example-ui" },
    });
  });

  afterEach(() => { process.env = env; });

  it("negotiates stateless streamable HTTP and advertises proposal-only tools", async () => {
    const init = await POST(request(rpc("initialize", { protocolVersion: "2025-06-18" })));
    expect(await init.json()).toMatchObject({ result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } });
    const list = await POST(request(rpc("tools/list"), { protocol: "2025-06-18" }));
    const tools = (await list.json()).result.tools;
    expect(tools.map((tool: { name: string }) => tool.name)).toEqual(["whoami", "list_platform_resources", "inspect_platform_resource", "propose_platform_change", "get_platform_change"]);
    expect(tools[3].inputSchema.properties.changes.description).toContain(
      "owner_team_slug to the resource_id from list_platform_resources(kind=owner_team)",
    );
    expect(GET(new NextRequest("https://caipe.example.com/api/mcp", { headers: { Authorization: "Bearer example" } })).status).toBe(405);
  });

  it("advertises the configured app name in MCP discovery and sign-in instructions", async () => {
    process.env.APP_NAME = "Example App";

    const initialized = await POST(request(rpc("initialize")));
    expect(await initialized.json()).toMatchObject({
      result: {
        serverInfo: { name: "example-app-platform", title: "Example App MCP" },
        instructions: expect.stringContaining("Example App Helper"),
      },
    });
    expect(await metadata().json()).toMatchObject({ resource_name: "Example App MCP" });

    const challenge = await POST(request(rpc("tools/list"), { token: "" }));
    expect(await challenge.json()).toEqual({ error: "Sign in to Example App to use the MCP endpoint." });
  });

  it("does not run a tool on a notification", async () => {
    const response = await POST(request({ jsonrpc: "2.0", method: "tools/call",
      params: { name: "propose_platform_change", arguments: { kind: "agent", operation: "create" } } }));
    expect(response.status).toBe(202);
    expect(propose).not.toHaveBeenCalled();
  });

  it("denies missing bearer credentials and service identities", async () => {
    const challenge = await POST(request(rpc("tools/list"), { token: "" }));
    expect(challenge.status).toBe(401);
    expect(challenge.headers.get("www-authenticate")).toBe('Bearer resource_metadata="https://caipe.example.com/.well-known/oauth-protected-resource/api/mcp", scope="caipe-mcp-dcr"');
    expect(await metadata().json()).toMatchObject({
      resource: "https://caipe.example.com/api/mcp",
      authorization_servers: ["https://login.example.com/realms/example"],
      scopes_supported: ["caipe-mcp-dcr"],
    });
    getAuth.mockResolvedValueOnce({ user: {}, session: { authMethod: "bearer", principalType: "service_account", isServiceAccount: true } });
    expect((await POST(request(rpc("tools/list")))).status).toBe(403);
  });

  it("requires the MCP OAuth audience and scope for external bearer requests", async () => {
    getAuth.mockRejectedValueOnce(new ApiError("scope missing", 403, "MCP_INSUFFICIENT_SCOPE"));
    const response = await POST(request(rpc("tools/list")));
    expect(response.status).toBe(403);
    expect(response.headers.get("www-authenticate")).toContain('error="insufficient_scope"');
    expect(getAuth).toHaveBeenCalledWith(expect.any(NextRequest), {
      strictOidcBearer: true,
      requireDirectOidcUser: true,
      oidcResource: { audience: "https://caipe.example.com/api/mcp", scope: "caipe-mcp-dcr" },
    });
    process.env.CAIPE_PLATFORM_MCP_OAUTH_ENABLED = "false";
    expect((await POST(request(rpc("tools/list")))).status).toBe(404);
    expect(metadata().status).toBe(404);
  });

  it("allows the first-party UI client on the internal endpoint", async () => {
    expect((await internalPost(request(rpc("tools/list")))).status).toBe(200);
    expect(getAuth).toHaveBeenCalledWith(expect.any(NextRequest), {
      strictOidcBearer: true, requireDirectOidcUser: true,
    });
    process.env.OIDC_CLIENT_ID = "other-ui";
    expect((await internalPost(request(rpc("tools/list")))).status).toBe(403);
  });

  it("carries the first-party bearer only to canonical reads that can resolve a RAG job", async () => {
    const accessToken = "example-browser-bearer";
    getAuth.mockResolvedValue({
      user: { email: "user@example.com" },
      session: { authMethod: "bearer", principalType: "oidc_user", sub: "test-user",
        authorizedParty: "example-ui", accessToken },
    });
    inspectResource.mockImplementation(async () => Response.json({ data: { ingestion_status: "active" } }));
    const read = (kind: string) => request(rpc("tools/call", {
      name: "inspect_platform_resource", arguments: { kind, resource_id: "example-resource" },
    }));
    const status = await internalPost(read("rag_web_source"));
    expect(JSON.stringify(await status.json())).not.toContain(accessToken);
    expect(platformMcpRequestIdentity(inspectResource.mock.calls[0][0])?.session.accessToken).toBe(accessToken);
    await internalPost(read("agent"));
    expect(platformMcpRequestIdentity(inspectResource.mock.calls[1][0])?.session.accessToken).toBeUndefined();
    await POST(read("rag_web_source"));
    expect(platformMcpRequestIdentity(inspectResource.mock.calls[2][0])?.session.accessToken).toBeUndefined();
  });

  it("requires a valid bot ticket and scopes changes to the assigned agent and knowledge", async () => {
    process.env.KEYCLOAK_BOT_CLIENT_ID = "example-slack";
    process.env.KEYCLOAK_BOT_AUDIENCE = "example-platform";
    const token = "bot-obo-jwt";
    const ticket = "a".repeat(64);
    const options = { token, ticket };
    const user = { email: "user@example.test", name: "Test User", role: "user" };
    const session = { authMethod: "bearer", principalType: "oidc_user", sub: "test-user", authorizedParty: "example-slack", isAuthorized: true };
    getAuth.mockResolvedValue({ user, session });
    expect((await internalPost(request(rpc("tools/list"), { token }))).status).toBe(403);
    expect((await internalPost(request(rpc("tools/list"), options))).status).toBe(403);

    findTicket.mockResolvedValue({ subject: "test-user", agent_id: "current-agent", surface: "slack" });
    const list = await internalPost(request(rpc("tools/list"), options));
    expect((await list.json()).result.tools.map((tool: { name: string }) => tool.name)).toEqual([
      "list_platform_resources", "inspect_platform_resource", "propose_platform_change", "get_platform_change",
    ]);
    expect(findTicket).toHaveBeenLastCalledWith({
      _id: opaqueSecretDigest(ticket), bearer_hash: opaqueSecretDigest(token), expires_at: { $gt: expect.any(Date) },
    });
    expect(getAuth).toHaveBeenLastCalledWith(expect.any(NextRequest), {
      strictOidcBearer: true, linkedBot: { client: "example-slack", audience: "example-platform" },
    });

    const change = { kind: "agent", operation: "update", resource_id: "current-agent", expected_revision: "a".repeat(64), reason: "Change instructions", changes: { system_prompt: "Instructions" } };
    const tool = (name: string, args: unknown) => rpc("tools/call", { name, arguments: args });
    for (const arguments_ of [
      { ...change, resource_id: "another-agent" },
      { ...change, operation: "create" },
      { ...change, expected_revision: undefined },
      { ...change, kind: "workflow" },
    ]) {
      const result = await internalPost(request(tool("propose_platform_change", arguments_), options));
      expect(await result.json()).toMatchObject({ error: { code: -32602 } });
    }
    expect(propose).not.toHaveBeenCalled();
    propose.mockImplementation(async (incoming: NextRequest) => {
      expect(platformMcpRequestIdentity(incoming)?.session.sub).toBe("test-user");
      return Response.json({ id: "b".repeat(24), status: "pending" });
    });
    await internalPost(request(tool("propose_platform_change", change), options));
    await internalPost(request(tool("propose_platform_change", { ...change, changes: { enabled: false } }), options));
    await internalPost(request(tool("propose_platform_change", {
      kind: "rag_web_source", operation: "create", reason: "Ingest example documentation",
      changes: { name: "Example docs", url: "https://example.test/docs" },
    }), options));
    expect(propose).toHaveBeenCalledTimes(3);
  });

  it("uses a fresh revision when the shared agent owner requests a standing instruction", async () => {
    process.env.KEYCLOAK_BOT_CLIENT_ID = "example-slack";
    getAuth.mockResolvedValue({ user: { email: "user@example.test" }, session: {
      authMethod: "bearer", principalType: "oidc_user", sub: "test-user", authorizedParty: "example-slack", isAuthorized: true,
    } });
    findTicket.mockResolvedValue({ subject: "test-user", agent_id: "current-agent", surface: "slack", shared: true });
    const agent = { _id: "current-agent", owner_subject: "test-user", system_prompt: "Existing instructions" };
    readAgent.mockResolvedValue(agent);
    propose.mockResolvedValue(Response.json({ data: { status: "pending" } }));

    const append = rpc("tools/call", { name: "propose_platform_change", arguments: {
      kind: "agent", operation: "update", resource_id: agent._id, reason: "Add a standing instruction",
      changes: { append_prompt_instruction: "Cite your sources." },
    } });
    const options = { token: "example-bot-token", ticket: "a".repeat(64) };
    expect((await internalPost(request(append, options))).status).toBe(200);
    expect(propose).toHaveBeenCalledTimes(1);
    expect(await propose.mock.calls[0][0].json()).toMatchObject({
      expected_revision: platformResourceRevision("agent", agent),
      changes: { system_prompt: "Existing instructions\n\nCite your sources." },
    });
    expect(inspectResource).not.toHaveBeenCalled();

    readAgent.mockResolvedValue({ ...agent, owner_subject: "new-owner" });
    expect((await internalPost(request(append, options))).status).toBe(403);
    expect(propose).toHaveBeenCalledTimes(1);
  });

  it("fails closed for unsafe RBAC, HTTP remote origin, foreign Origin and unsupported MCP version", async () => {
    expect((await POST(request(rpc("ping"), { origin: "https://foreign.example.com" }))).status).toBe(403);
    expect((await POST(request(rpc("ping"), { protocol: "2000-01-01" }))).status).toBe(400);
    process.env.NEXTAUTH_URL = "http://caipe.example.com";
    expect((await POST(request(rpc("ping")))).status).toBe(404);
    process.env.NEXTAUTH_URL = "https://caipe.example.com";
    process.env.CAIPE_UNSAFE_RBAC_BYPASS = "true";
    expect((await POST(request(rpc("ping")))).status).toBe(404);
  });

  it("limits the body while it is being read", async () => {
    const response = await POST(request(rpc("ping", { oversized: "x".repeat(600_000) })));
    expect(response.status).toBe(413);
    expect(propose).not.toHaveBeenCalled();
  });

  it("delegates connection requests under the actual user and returns an inline proposal with a review command", async () => {
    const changeId = "chg_520f1588-4804-4a65-bbfe-3c096bbb620a";
    const review = { diff: { system_prompt: { before: "Be concise.", after: "Share one example." } } };
    propose.mockResolvedValue(Response.json({ data: {
      change_id: changeId, status: "pending", review,
    } }, { status: 201 }));
    const arguments_ = { kind: "agent", operation: "update", resource_id: "example-agent", changes: { system_prompt: "Share one example." }, reason: "Clarify output." };
    const response = await POST(request(rpc("tools/call", { name: "propose_platform_change", arguments: arguments_ })));
    const forwarded = propose.mock.calls[0][0] as NextRequest;
    expect((getAuth.mock.calls[0][0] as NextRequest).headers.get("Authorization")).toBe("Bearer platform-jwt");
    expect(forwarded.headers.has("Authorization")).toBe(false);
    expect(platformMcpRequestIdentity(forwarded)?.session).toMatchObject({ sub: "test-user", accessToken: undefined });
    expect(await forwarded.json()).toEqual(arguments_);
    const result = (await response.json()).result;
    expect(JSON.parse(result.content[0].text)).toMatchObject({ review, review_command: `Review ${changeId}` });
    expect(JSON.parse(result.content[0].text).review_url).toBe(`https://caipe.example.com/platform/changes/${changeId}`);
  });

  it("drops upstream errors and rejects inputs outside the published schema", async () => {
    inspectResource.mockResolvedValue(Response.json({ error: "sensitive provider details" }, { status: 403 }));
    const args = { kind: "agent", resource_id: "example-agent" };
    const failure = await POST(request(rpc("tools/call", { name: "inspect_platform_resource", arguments: args })));
    expect(JSON.stringify(await failure.json())).not.toContain("sensitive provider details");

    const invalid = await POST(request(rpc("tools/call", { name: "inspect_platform_resource", arguments: { ...args, role: "admin" } })));
    const result = (await invalid.json()).result;
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({ status: 400 });
    expect(inspectResource).toHaveBeenCalledTimes(1);
  });

  it("preserves the user-only creation blocker without returning backend error details", async () => {
    propose.mockResolvedValue(Response.json({
      code: "PLATFORM_AGENT_VISIBILITY", error: "internal validation details",
    }, { status: 400 }));
    const response = await POST(request(rpc("tools/call", { name: "propose_platform_change", arguments: {
      kind: "agent", operation: "create", clone_from_agent_id: "agent-example",
      changes: { name: "Example Copy", visibility: "private" }, reason: "Try a separate copy.",
    } })));
    const result = (await response.json()).result;
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual({
      code: "PLATFORM_AGENT_VISIBILITY", status: 400,
      error: "New agents are team-owned in this flow. User-only visibility is unavailable.",
    });
  });

  it.each([
    ["PLATFORM_AGENT_TEAM_FIELD", "Set changes.owner_team_slug to its returned resource_id."],
    ["PLATFORM_AGENT_TEAM_REQUIRED", "Set changes.owner_team_slug to its returned resource_id."],
    ["PLATFORM_AGENT_MODEL_FIELDS", "Set changes.model to {id, provider}"],
    ["PLATFORM_CHANGE_UNSUPPORTED_FIELDS", "Remove unsupported fields from changes"],
  ])("provides a safe correction for %s", async (code, hint) => {
    propose.mockResolvedValue(Response.json({ code, error: "internal validation details" }, { status: 400 }));
    const response = await POST(request(rpc("tools/call", { name: "propose_platform_change", arguments: {
      kind: "agent", operation: "create", clone_from_agent_id: "agent-example",
      changes: { name: "Example Copy", owner_team_id: "example-team" }, reason: "Try a separate copy.",
    } })));
    const result = (await response.json()).result;
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual({
      code, status: 400, error: expect.stringContaining(hint),
    });
    expect(result.content[0].text).not.toContain("internal validation details");
  });

  it("identifies the supported limit so clients can correct a catalog request", async () => {
    const response = await POST(request(rpc("tools/call", {
      name: "list_platform_resources",
      arguments: { kind: "agent", limit: 100 },
    })));
    const result = (await response.json()).result;
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual({
      code: "INVALID_TOOL_ARGUMENTS",
      status: 400,
      argument: "limit",
      error: 'Argument "limit" must be at most 50.',
    });
  });
});
