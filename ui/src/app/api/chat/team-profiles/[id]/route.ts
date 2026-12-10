import { NextRequest, NextResponse } from "next/server";
import { authenticateChatStreamRequest } from "@/app/api/v1/chat/_stream-auth";
import { ApiError, withErrorHandler } from "@/lib/api-middleware";
import { listChatDirectoryAgents } from "@/lib/chat-agent-directory.server";
import { requireAgentUsePermission } from "@/lib/rbac/openfga-agent-authz";

type Context = { params: Promise<{ id: string }> };

async function accessibleProfile(request: NextRequest, context: Context) {
  const auth = await authenticateChatStreamRequest(request);
  if (auth instanceof NextResponse) return auth;
  const { id } = await context.params;
  if (!/^a2a-remote-[a-z0-9-]{1,100}$/.test(id)) throw new ApiError("Team profile unavailable", 404);
  const denied = await requireAgentUsePermission({ ...auth, agentId: id });
  if (denied) return denied;
  const catalog = await listChatDirectoryAgents(auth, request.signal);
  const entry = catalog.find(agent => agent.id === id);
  if (!entry) throw new ApiError("Team profile unavailable", 404);
  return entry;
}

export const GET = withErrorHandler(async (request: NextRequest, context: Context) => {
  const entry = await accessibleProfile(request, context);
  if (entry instanceof NextResponse) return entry;
  const interfaceUrl = new URL(request.nextUrl.pathname, process.env.NEXTAUTH_URL);
  return NextResponse.json({
    name: entry.name,
    version: "1.0.0",
    description: "An approved skill for roster-based team runs.",
    supportedInterfaces: [{ url: interfaceUrl.toString(), protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    capabilities: { streaming: false },
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: entry.skills.map(skill => ({
      id: skill,
      name: skill.split("/").at(-1)?.replaceAll("_", " ") ?? skill,
      description: "Available during team runs in the chat workspace.",
      tags: ["team"],
    })),
  }, { headers: { "Cache-Control": "no-store" } });
});

export const POST = withErrorHandler(async (request: NextRequest, context: Context) => {
  const entry = await accessibleProfile(request, context);
  if (entry instanceof NextResponse) return entry;
  throw new ApiError("Run this skill as part of a team chat by messaging the primary agent.", 409);
});
