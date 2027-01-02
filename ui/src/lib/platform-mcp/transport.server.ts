import { NextRequest, NextResponse } from "next/server";

import { ApiError } from "@/lib/api-error";
import { getAuthFromBearerOrSession } from "@/lib/api-middleware";
import { getConfig } from "@/lib/config";
import { readBodyWithLimit } from "@/lib/request-body";
import {
  authenticatePlatformBot, isPlatformBotCall, isPlatformBotTool,
  PLATFORM_BOT_CHAT_HEADER, requireBotAgentOwner, resolvePlatformBotChatTicket,
} from "@/lib/platform-mcp/bot-chat.server";
import { platformMcpName } from "@/lib/platform-mcp/branding";
import { PLATFORM_MCP_SCOPE, platformMcpOAuth, platformMcpOrigin } from "@/lib/platform-mcp/config";
import { callPlatformTool, isObject, PLATFORM_TOOLS } from "@/lib/platform-mcp/tools.server";
import { platformResourceRevision } from "@/lib/platform-resource-state.server";

const DEFAULT_PROTOCOL = "2025-11-25";
const SUPPORTED_PROTOCOLS = new Set([DEFAULT_PROTOCOL, "2025-06-18", "2025-03-26"]);
const MAX_REQUEST_BYTES = 512 * 1024;
const HEADERS = { "Cache-Control": "no-store" };

function rpc(id: string | number | null, payload: object, status = 200) {
  return NextResponse.json({ jsonrpc: "2.0", id, ...payload }, { status, headers: HEADERS });
}

function error(id: string | number | null, code: number, message: string, status = 200) {
  return rpc(id, { error: { code, message } }, status);
}

function authenticationError(status: number, metadata?: string, oauthError?: string) {
  const challenge = metadata
    ? `Bearer resource_metadata="${metadata}", scope="${PLATFORM_MCP_SCOPE}"${oauthError ? `, error="${oauthError}"` : ""}`
    : 'Bearer realm="caipe-platform"';
  const message = status === 503 ? "Authentication is temporarily unavailable."
    : `Sign in to ${getConfig("appName")} to use the MCP endpoint.`;
  return NextResponse.json({ error: message }, {
    status,
    headers: { ...HEADERS, ...((status === 401 || oauthError === "insufficient_scope") && { "WWW-Authenticate": challenge }) },
  });
}

export async function platformMcpPost(request: NextRequest, internal = false) {
  const origin = platformMcpOrigin();
  if (!origin) return new NextResponse(null, { status: 404, headers: HEADERS });
  const requestOrigin = request.headers.get("origin");
  if (requestOrigin && requestOrigin !== origin) return new NextResponse(null, { status: 403, headers: HEADERS });

  const oauth = internal ? null : platformMcpOAuth();
  const accessToken = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!internal && !oauth) return new NextResponse(null, { status: 404, headers: HEADERS });
  if (!accessToken) return authenticationError(401, oauth?.metadataUrl);
  let auth: Awaited<ReturnType<typeof getAuthFromBearerOrSession>>;
  let botTurn: Awaited<ReturnType<typeof resolvePlatformBotChatTicket>> = null;
  try {
    const botTicket = internal ? request.headers.get(PLATFORM_BOT_CHAT_HEADER) : null;
    if (botTicket !== null) {
      botTurn = await resolvePlatformBotChatTicket(botTicket, accessToken);
      if (!botTurn) return authenticationError(403);
      const botAuth = await authenticatePlatformBot(accessToken, request.url, botTurn.surface);
      if (!botAuth || botAuth.session.sub !== botTurn.subject) return authenticationError(403);
      auth = botAuth;
    } else {
      const authRequest = new NextRequest(request.url, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      auth = await getAuthFromBearerOrSession(authRequest, {
        strictOidcBearer: true,
        requireDirectOidcUser: true,
        ...(oauth && { oidcResource: { audience: oauth.resource, scope: PLATFORM_MCP_SCOPE } }),
      });
      if (auth.session.authMethod !== "bearer" || auth.session.principalType !== "oidc_user" ||
          auth.session.isServiceAccount || auth.session.isAuthorized === false || !auth.session.sub ||
          (internal && (!process.env.OIDC_CLIENT_ID || auth.session.authorizedParty !== process.env.OIDC_CLIENT_ID))) {
        return authenticationError(403);
      }
    }
  } catch (err) {
    if (err instanceof ApiError && err.code === "MCP_INSUFFICIENT_SCOPE" && oauth) {
      return authenticationError(403, oauth.metadataUrl, "insufficient_scope");
    }
    const status = err instanceof ApiError && err.statusCode < 500 ? err.statusCode : 503;
    return authenticationError(status, oauth?.metadataUrl, status === 401 ? "invalid_token" : undefined);
  }

  const protocol = request.headers.get("mcp-protocol-version");
  if (protocol && !SUPPORTED_PROTOCOLS.has(protocol)) return error(null, -32600, "Unsupported MCP protocol version.", 400);
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return error(null, -32600, "Content-Type must be application/json.", 415);
  }
  const accept = request.headers.get("accept");
  if (accept && !accept.split(",").some((part) => ["application/json", "application/*", "*/*"].includes(part.split(";")[0].trim()))) {
    return error(null, -32600, "This endpoint returns application/json.", 406);
  }

  let payload: unknown;
  try {
    const body = await readBodyWithLimit(request, MAX_REQUEST_BYTES);
    if (!body) return error(null, -32600, "Request is too large.", 413);
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    return error(null, -32700, "Invalid JSON.", 400);
  }
  if (!isObject(payload) || payload.jsonrpc !== "2.0") return error(null, -32600, "Invalid JSON-RPC request.", 400);
  if (payload.id === undefined &&
      (typeof payload.method === "string" || Object.hasOwn(payload, "result") || Object.hasOwn(payload, "error"))) {
    return new NextResponse(null, { status: 202, headers: HEADERS });
  }
  if (typeof payload.method !== "string" || (typeof payload.id !== "string" && !Number.isSafeInteger(payload.id))) {
    return error(null, -32600, "Invalid JSON-RPC request.", 400);
  }
  const id = payload.id as number | string;
  const params = payload.params ?? {};
  if (!isObject(params)) return error(id, -32602, "Invalid parameters.");
  switch (payload.method) {
    case "initialize": {
      const appName = getConfig("appName");
      return rpc(id, { result: {
        protocolVersion: typeof params.protocolVersion === "string" && SUPPORTED_PROTOCOLS.has(params.protocolVersion)
          ? params.protocolVersion : DEFAULT_PROTOCOL,
        serverInfo: { name: `${platformMcpName(appName)}-platform`, title: `${appName} MCP`, version: "1.0.0" },
        capabilities: { tools: {} },
        instructions: `Show the proposed changes inline. Apply only through an explicit human confirmation. Give the user the returned review_url to open in their signed-in browser. They can also paste the review command into ${appName} Helper if enabled.`,
      } });
    }
    case "ping":
      return rpc(id, { result: {} });
    case "tools/list":
      return rpc(id, { result: { tools: botTurn
        ? PLATFORM_TOOLS.filter(tool => isPlatformBotTool(tool.name))
        : PLATFORM_TOOLS } });
    case "tools/call": {
      const input = params.arguments ?? {};
      if (!isObject(input) || !PLATFORM_TOOLS.some((tool) => tool.name === params.name)) {
        return error(id, -32602, "Unknown tool or invalid arguments.");
      }
      if (botTurn && !isPlatformBotCall(botTurn, params.name, input)) {
        return error(id, -32602, "This chat can only propose changes to its current agent and Knowledge Bases.");
      }
      let sharedPromptAppend: true | undefined;
      if (botTurn?.shared) {
        try {
          const agent = await requireBotAgentOwner(auth.session, botTurn.agent_id);
          if (params.name === "propose_platform_change" && input.kind === "agent" && isObject(input.changes) &&
              Object.hasOwn(input.changes, "append_prompt_instruction")) {
            const { append_prompt_instruction: instruction, ...changes } = input.changes;
            if (typeof instruction !== "string" || !instruction.trim() || Object.hasOwn(changes, "system_prompt")) {
              return error(id, -32602, "Provide an instruction to append or a replacement prompt.");
            }
            input.changes = { ...changes, system_prompt: `${agent.system_prompt}\n\n${instruction.trim()}` };
            input.expected_revision ??= platformResourceRevision("agent", { ...agent });
            sharedPromptAppend = true;
          }
        } catch {
          return authenticationError(403);
        }
      }
      // Canonical status reads use the first-party user's bearer to authorize the RAG job.
      const firstPartyRead = internal && (params.name === "get_platform_change" ||
        (params.name === "inspect_platform_resource" && input.kind === "rag_web_source"));
      const result = await callPlatformTool(String(params.name), input, {
        origin,
        identity: {
          user: auth.user,
          session: { ...auth.session, accessToken: firstPartyRead ? auth.session.accessToken : undefined },
          ...(botTurn && { botReview: { surface: botTurn.surface, conversation_id: botTurn.conversation_id,
            agent_id: botTurn.agent_id, ...(botTurn.shared && { shared: true }) } }),
          ...(sharedPromptAppend && { sharedPromptAppend }),
        },
      });
      return rpc(id, { result });
    }
    default:
      return error(id, -32601, "Method not found.");
  }
}

export function platformMcpGet(request: NextRequest, internal = false) {
  const oauth = internal ? null : platformMcpOAuth();
  if (oauth && !request.headers.has("authorization")) return authenticationError(401, oauth.metadataUrl);
  const enabled = oauth || (internal && platformMcpOrigin());
  return new NextResponse(null, { status: enabled ? 405 : 404, headers: { ...HEADERS, Allow: "POST" } });
}
