import type { NextRequest } from "next/server";
import type { getAuthFromBearerOrSession } from "@/lib/api-middleware";
import type { PlatformBotReviewScope } from "@/lib/platform-mcp/bot-chat.server";

export type PlatformMcpRequestIdentity = Awaited<ReturnType<typeof getAuthFromBearerOrSession>> & {
  botReview?: PlatformBotReviewScope;
  sharedPromptAppend?: true;
};

// MCP tools invoke selected BFF handlers in-process. Bind identity to the
// server-created request object so HTTP callers cannot supply it in headers.
const identities = new WeakMap<NextRequest, PlatformMcpRequestIdentity>();

export function bindPlatformMcpRequestIdentity(request: NextRequest, identity: PlatformMcpRequestIdentity): void {
  identities.set(request, identity);
}

export function platformMcpRequestIdentity(request: NextRequest) {
  return identities.get(request);
}
