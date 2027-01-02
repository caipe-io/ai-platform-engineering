import { getConfig } from "@/lib/config";
import { PLATFORM_MCP_SCOPE, platformMcpOAuth } from "@/lib/platform-mcp/config";

export const dynamic = "force-dynamic";

export function GET() {
  const oauth = platformMcpOAuth();
  const headers = { "Cache-Control": "no-store" };
  if (!oauth) return new Response(null, { status: 404, headers });
  return Response.json({
    resource: oauth.resource,
    resource_name: `${getConfig("appName")} MCP`,
    authorization_servers: [oauth.issuer],
    scopes_supported: [PLATFORM_MCP_SCOPE],
    bearer_methods_supported: ["header"],
  }, { headers });
}
