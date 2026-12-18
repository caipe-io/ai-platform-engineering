/**
 * Shared HTTP MCP JSON-RPC helpers for BFF probe and test-tool routes.
 */


import crypto from "crypto";

import { ApiError } from "@/lib/api-middleware";
import { isMcpCredentialUnavailableError, resolveMcpHeaderCredentials } from "@/lib/mcp-credential-headers";
import { writeOpenFgaTuples, type OpenFgaTupleKey } from "@/lib/rbac/openfga";
import type { MCPServerConfig, MCPToolInfo } from "@/types/dynamic-agent";
import type { NextRequest } from "next/server";

// "local" contexts (minted by POST /api/mcp-servers/agent-context for CLI/
// local callers, e.g. Claude Code's forge-rag MCP server) get a much longer
// TTL than "dynamic" ones (Dynamic Agents runtime, the diagnostic test-tool
// flow below). Those clients cache MCP headers for the life of a whole
// session/connection rather than refreshing per request, so a short TTL
// would force a re-auth or a failed-then-retried tool call every few
// minutes. A longer TTL is safe here because the openfga-authz-bridge skips
// the agent:<id> can_use/can_call checks entirely for "local" contexts —
// they carry no delegated authority beyond what the signed-in user already
// has, so there's no separate grant window to bound tightly. See the
// "kind" handling in deploy/openfga/bridge/main.py.
type AgentContextKind = "dynamic" | "local";
const AGENT_CONTEXT_TTL_SECONDS: Record<AgentContextKind, number> = {
  dynamic: 300,
  local: 60 * 60 * 8,
};

type AuthSession = {
  sub?: string;
  accessToken?: string;
} | null | undefined;

function parseSseJson(text: string): unknown | null {
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice("data:".length).trim();
    if (!data || data === "[DONE]") continue;
    try {
      return JSON.parse(data);
    } catch {
      continue;
    }
  }
  return null;
}

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

function b64url(data: string): string {
  return Buffer.from(data, "utf8").toString("base64url");
}

export function diagnosticAgentId(serverId: string, session: AuthSession): string {
  const subject = typeof session?.sub === "string" && session.sub.trim() ? session.sub.trim() : "unknown";
  const hash = crypto.createHash("sha256").update(`${serverId}\n${subject}`).digest("hex").slice(0, 16);
  return `mcp-test-${serverId}-${hash}`.replace(/[^A-Za-z0-9._~@|*+=,/-]/g, "-").slice(0, 191);
}

export function localAgentContextId(session: AuthSession): string {
  const subject = typeof session?.sub === "string" && session.sub.trim() ? session.sub.trim() : "unknown";
  const hash = crypto.createHash("sha256").update(subject).digest("hex").slice(0, 16);
  return `mcp-local-agent-${hash}`.replace(/[^A-Za-z0-9._~@|*+=,/-]/g, "-").slice(0, 191);
}

export function buildAgentContextHeaders(
  agentId: string,
  kind: AgentContextKind = "dynamic",
): Record<string, string> {
  const secret = process.env.CAIPE_AGENT_CONTEXT_HMAC_SECRET?.trim();
  if (!secret) return {};

  const issuedAt = Math.floor(Date.now() / 1000);
  const payload = {
    agent_id: agentId,
    iat: issuedAt,
    exp: issuedAt + AGENT_CONTEXT_TTL_SECONDS[kind],
    kind,
  };
  const encoded = b64url(JSON.stringify(payload));
  const signature = crypto.createHmac("sha256", secret).update(encoded).digest("hex");
  return {
    "X-CAIPE-Agent-Context": encoded,
    "X-CAIPE-Agent-Context-Signature": signature,
  };
}

export function isAgentGatewayEndpoint(server: MCPServerConfig): boolean {
  if (server.source === "agentgateway" || server.agentgateway_discovered) return true;
  if (!server.endpoint) return false;

  const base = stripTrailingSlash(process.env.AGENT_GATEWAY_URL || "http://agentgateway:4000");
  try {
    const endpointUrl = new URL(server.endpoint);
    const baseUrl = new URL(base);
    return endpointUrl.origin === baseUrl.origin && endpointUrl.pathname.startsWith("/mcp");
  } catch {
    return false;
  }
}

function diagnosticOpenFgaTuples(
  serverId: string,
  agentId: string,
  session: AuthSession,
): OpenFgaTupleKey[] {
  const subject = typeof session?.sub === "string" ? session.sub.trim() : "";
  if (!subject) return [];
  return [
    { user: `user:${subject}`, relation: "user", object: `agent:${agentId}` },
    { user: `agent:${agentId}`, relation: "caller", object: `tool:${serverId}/*` },
  ];
}

export async function grantDiagnosticAgentAccess(
  serverId: string,
  agentId: string,
  session: AuthSession,
): Promise<OpenFgaTupleKey[]> {
  const writes = diagnosticOpenFgaTuples(serverId, agentId, session);
  if (!writes.length) return [];
  await writeOpenFgaTuples({ writes, deletes: [] });
  return writes;
}

export async function revokeDiagnosticAgentAccess(
  tuples: OpenFgaTupleKey[],
  logLabel = "mcp-http-server-client",
): Promise<void> {
  if (!tuples.length) return;
  try {
    await writeOpenFgaTuples({ writes: [], deletes: tuples });
  } catch (error) {
    console.warn(`[${logLabel}] failed to remove diagnostic AgentGateway tuples`, error);
  }
}

async function readJsonOrSse(response: Response, allowEmpty = false): Promise<unknown> {
  const contentType = response.headers.get("content-type") || "";
  const text = await response.text();
  if (allowEmpty && !text.trim()) return null;
  if (contentType.includes("application/json")) return JSON.parse(text);
  const sseJson = contentType.includes("text/event-stream") ? parseSseJson(text) : null;
  if (sseJson) return sseJson;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function mcpJsonRpc(input: {
  endpoint: string;
  payload: Record<string, unknown>;
  headers: Record<string, string>;
  sessionId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ ok: boolean; status: number; payload: unknown; sessionId?: string }> {
  // An admission deadline may have elapsed while credentials were resolving.
  input.signal?.throwIfAborted();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), input.timeoutMs ?? 15_000);
  try {
    const response = await fetch(input.endpoint, {
      ...(new Headers(input.headers).has("X-Jira-API-Token") ? { redirect: "error" as const } : {}),
      method: "POST",
      signal: input.signal ? AbortSignal.any([controller.signal, input.signal]) : controller.signal,
      headers: {
        accept: "application/json, text/event-stream;q=0.9, */*;q=0.1",
        "content-type": "application/json",
        ...input.headers,
        ...(input.sessionId ? { "mcp-session-id": input.sessionId } : {}),
      },
      body: JSON.stringify(input.payload),
    });
    // Authentication failures may have an empty or non-JSON body. Preserve the
    // HTTP status before decoding so callers can handle unavailable connections.
    rejectMcpAuthorization(response.status);
    return {
      ok: response.ok,
      status: response.status,
      payload: await readJsonOrSse(response, response.ok && typeof input.payload.method === "string" && input.payload.method.startsWith("notifications/")),
      sessionId: response.headers.get("mcp-session-id") ?? input.sessionId,
    };
  } finally {
    clearTimeout(timeout);
  }
}

function normalizeTool(tool: unknown): MCPToolInfo | null {
  if (!tool || typeof tool !== "object") return null;
  const candidate = tool as {
    name?: unknown;
    namespaced_name?: unknown;
    description?: unknown;
    inputSchema?: unknown;
    input_schema?: unknown;
  };
  if (typeof candidate.name !== "string" || !candidate.name.trim()) return null;
  const name = candidate.name.trim();
  const namespacedName =
    typeof candidate.namespaced_name === "string" && candidate.namespaced_name.trim()
      ? candidate.namespaced_name.trim()
      : name;
  const inputSchema = candidate.inputSchema ?? candidate.input_schema;
  return {
    name,
    namespaced_name: namespacedName,
    description: typeof candidate.description === "string" ? candidate.description : "",
    ...(inputSchema !== undefined ? { inputSchema } : {}),
  };
}

function extractTools(payload: unknown): MCPToolInfo[] | null {
  const body = payload as { result?: { tools?: unknown }; tools?: unknown } | null;
  const tools = Array.isArray(body?.result?.tools)
    ? body.result.tools
    : Array.isArray(body?.tools)
      ? body.tools
      : null;
  if (!tools) return null;
  return tools.map(normalizeTool).filter((tool): tool is MCPToolInfo => Boolean(tool));
}

async function buildMcpRequestHeaders(input: {
  request: NextRequest;
  session: AuthSession;
  server: MCPServerConfig;
  viaAgentGateway: boolean;
  serverId: string;
  agentId?: string;
}): Promise<Record<string, string>> {
  try {
    const { headers } = await resolveMcpHeaderCredentials({
      request: input.request,
      session: input.session,
      server: input.server,
      viaAgentGateway: input.viaAgentGateway,
      retrievalCaller: "mcp-http-server-client",
    });
    const contextHeaders = buildAgentContextHeaders(input.agentId ?? diagnosticAgentId(input.serverId, input.session));
    if (input.agentId && Object.keys(contextHeaders).length === 0) {
      throw new ApiError("Agent context signing is unavailable", 503, "AGENT_CONTEXT_UNAVAILABLE");
    }
    return {
      ...headers,
      ...contextHeaders,
    };
  } catch (error) {
    if (isMcpCredentialUnavailableError(error)) {
      throw new ApiError("Connect or reconnect your provider account to use this MCP connection", 401, "MCP_CREDENTIAL_UNAVAILABLE");
    }
    if (error instanceof Error && error.message === "MCP_AUTH_REQUIRED") {
      throw new ApiError(
        "A signed-in user token is required for AgentGateway-routed MCP servers",
        401,
        "MCP_AUTH_REQUIRED",
      );
    }
    throw error;
  }
}

export async function listHttpMcpTools(input: {
  request: NextRequest;
  session: AuthSession;
  server: MCPServerConfig & { endpoint: string };
  serverId: string;
  agentId?: string;
  signal?: AbortSignal;
}): Promise<{ tools: MCPToolInfo[]; sessionId?: string }> {
  const viaAgentGateway = isAgentGatewayEndpoint(input.server);
  const diagnosticAgent = diagnosticAgentId(input.serverId, input.session);
  const diagnosticTuples = viaAgentGateway && !input.agentId
    ? await grantDiagnosticAgentAccess(input.serverId, diagnosticAgent, input.session)
    : [];

  try {
    const headers = await buildMcpRequestHeaders({
      request: input.request,
      session: input.session,
      server: input.server,
      viaAgentGateway,
      serverId: input.serverId,
      agentId: input.agentId,
    });

    async function collectPages(first: Awaited<ReturnType<typeof mcpJsonRpc>>, initialTools: MCPToolInfo[]): Promise<{ tools: MCPToolInfo[]; sessionId?: string }> {
      const tools = [...initialTools];
      const cursors = new Set<string>();
      let page = first;
      while (true) {
        const payload = page.payload as { result?: { nextCursor?: unknown }; nextCursor?: unknown } | null;
        const cursor = payload?.result?.nextCursor ?? payload?.nextCursor;
        if (cursor === undefined || cursor === null || cursor === "") return { tools, sessionId: page.sessionId };
        // Reject looping/unbounded catalogs instead of returning a partial list.
        if (typeof cursor !== "string" || cursors.has(cursor) || cursors.size >= 99) {
          throw new ApiError("MCP tools/list pagination is invalid or exceeds 100 pages", 502, "MCP_LIST_INVALID");
        }
        cursors.add(cursor);
        page = await mcpJsonRpc({
          endpoint: input.server.endpoint, headers, sessionId: page.sessionId,
          payload: { jsonrpc: "2.0", id: `tools-list-${Date.now()}`, method: "tools/list", params: { cursor } },
          timeoutMs: 5_000, signal: input.signal,
        });
        rejectMcpAuthorization(page.status);
        if (!page.ok) throw new ApiError(`MCP tools/list failed with HTTP ${page.status}`, 502, "MCP_LIST_FAILED");
        const nextTools = extractTools(page.payload);
        if (!nextTools) throw new ApiError("MCP tools/list returned an unexpected payload", 502, "MCP_LIST_INVALID");
        tools.push(...nextTools);
      }
    }

    const first = await mcpJsonRpc({
      endpoint: input.server.endpoint,
      headers,
      payload: {
        jsonrpc: "2.0",
        id: `tools-list-${Date.now()}`,
        method: "tools/list",
        params: {},
      },
      timeoutMs: 5_000,
      signal: input.signal,
    });
    rejectMcpAuthorization(first.status);
    if (first.ok) {
      const tools = extractTools(first.payload);
      if (tools) return await collectPages(first, tools);
    }

    const initialized = await mcpJsonRpc({
      endpoint: input.server.endpoint,
      headers,
      payload: {
        jsonrpc: "2.0",
        id: `initialize-${Date.now()}`,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "caipe-ui", version: "0.5.16" },
        },
      },
      timeoutMs: 5_000,
      signal: input.signal,
    });
    rejectMcpAuthorization(initialized.status);
    if (!initialized.ok || !initialized.sessionId || (initialized.payload as { error?: unknown } | null)?.error) {
      throw new ApiError(`MCP initialize failed with HTTP ${initialized.status}`, 502, "MCP_INIT_FAILED");
    }

    const ready = await mcpJsonRpc({
      endpoint: input.server.endpoint, headers, sessionId: initialized.sessionId,
      payload: { jsonrpc: "2.0", method: "notifications/initialized" },
      timeoutMs: 5_000, signal: input.signal,
    });
    rejectMcpAuthorization(ready.status);
    if (!ready.ok || (ready.payload as { error?: unknown } | null)?.error) {
      throw new ApiError(`MCP initialized notification failed with HTTP ${ready.status}`, 502, "MCP_INIT_FAILED");
    }

    const listed = await mcpJsonRpc({
      endpoint: input.server.endpoint,
      headers,
      sessionId: initialized.sessionId,
      payload: {
        jsonrpc: "2.0",
        id: `tools-list-${Date.now()}`,
        method: "tools/list",
        params: {},
      },
      timeoutMs: 5_000,
      signal: input.signal,
    });
    rejectMcpAuthorization(listed.status);
    if (!listed.ok) {
      throw new ApiError(`MCP tools/list failed with HTTP ${listed.status}`, 502, "MCP_LIST_FAILED");
    }
    const tools = extractTools(listed.payload);
    if (!tools) {
      throw new ApiError("MCP tools/list returned an unexpected payload", 502, "MCP_LIST_INVALID");
    }
    return await collectPages(listed, tools);
  } finally {
    await revokeDiagnosticAgentAccess(diagnosticTuples, "mcp-http-server-client");
  }
}

function rejectMcpAuthorization(status: number): void {
  if (status === 401) {
    throw new ApiError("MCP authentication was rejected; check your sign-in and connected credentials", 401, "MCP_AUTH_REQUIRED");
  }
  if (status === 403) {
    throw new ApiError("MCP tool access denied; check your MCP server and tool-call permissions", 403, "MCP_TOOL_ACCESS_DENIED");
  }
}

/** Invoke once under the real agent policy; retries must never repeat tool side effects. */
export async function callHttpMcpTool(input: {
  request: NextRequest;
  session: AuthSession;
  server: MCPServerConfig & { endpoint: string };
  serverId: string;
  agentId: string;
  toolName: string;
  args: Record<string, unknown>;
}): Promise<unknown> {
  const headers = await buildMcpRequestHeaders({ ...input, viaAgentGateway: true });
  const initialized = await mcpJsonRpc({ endpoint: input.server.endpoint, headers,
    payload: { jsonrpc: "2.0", id: crypto.randomUUID(), method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "harness-tool-broker", version: "1" } } } });
  rejectMcpAuthorization(initialized.status);
  if (!initialized.ok || (initialized.payload as { error?: unknown })?.error) {
    throw new ApiError("MCP initialization failed", 502, "MCP_INIT_FAILED");
  }
  const ready = await mcpJsonRpc({ endpoint: input.server.endpoint, headers, sessionId: initialized.sessionId,
    payload: { jsonrpc: "2.0", method: "notifications/initialized" } });
  rejectMcpAuthorization(ready.status);
  if (!ready.ok) throw new ApiError("MCP initialization was not acknowledged", 502, "MCP_INIT_FAILED");
  const result = await mcpJsonRpc({ endpoint: input.server.endpoint, headers,
    sessionId: initialized.sessionId, timeoutMs: 900_000,
    payload: { jsonrpc: "2.0", id: crypto.randomUUID(), method: "tools/call",
      params: { name: input.toolName, arguments: input.args } } });
  rejectMcpAuthorization(result.status);
  const payload = result.payload as { result?: unknown; error?: unknown } | null;
  if (!result.ok || !payload || payload.error || payload.result === undefined) {
    throw new ApiError("MCP tool invocation failed; the request was not retried", 502, "MCP_CALL_FAILED");
  }
  return payload.result;
}

export async function listDirectHttpMcpTools(input: {
  endpoint: string;
  timeoutMs?: number;
}): Promise<{ tools: MCPToolInfo[]; sessionId?: string }> {
  // Health diagnostics are read-only: list tools directly without temporary
  // AgentGateway authorization tuples or tool invocation smoke tests.
  const headers: Record<string, string> = {};
  const first = await mcpJsonRpc({
    endpoint: input.endpoint,
    headers,
    payload: {
      jsonrpc: "2.0",
      id: `tools-list-${Date.now()}`,
      method: "tools/list",
      params: {},
    },
    timeoutMs: input.timeoutMs,
  });
  if (first.ok) {
    const tools = extractTools(first.payload);
    if (tools) return { tools, sessionId: first.sessionId };
  }

  const initialized = await mcpJsonRpc({
    endpoint: input.endpoint,
    headers,
    payload: {
      jsonrpc: "2.0",
      id: `initialize-${Date.now()}`,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "caipe-ui-health", version: "0.5.16" },
      },
    },
    timeoutMs: input.timeoutMs,
  });
  if (!initialized.ok || !initialized.sessionId) {
    throw new ApiError(`MCP initialize failed with HTTP ${initialized.status}`, 502, "MCP_INIT_FAILED");
  }

  const listed = await mcpJsonRpc({
    endpoint: input.endpoint,
    headers,
    sessionId: initialized.sessionId,
    payload: {
      jsonrpc: "2.0",
      id: `tools-list-${Date.now()}`,
      method: "tools/list",
      params: {},
    },
    timeoutMs: input.timeoutMs,
  });
  if (!listed.ok) {
    throw new ApiError(`MCP tools/list failed with HTTP ${listed.status}`, 502, "MCP_LIST_FAILED");
  }

  const tools = extractTools(listed.payload);
  if (!tools) {
    throw new ApiError("MCP tools/list returned an unexpected payload", 502, "MCP_LIST_INVALID");
  }
  return { tools, sessionId: initialized.sessionId };
}
