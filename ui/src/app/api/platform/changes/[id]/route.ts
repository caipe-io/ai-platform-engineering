import type { NextRequest } from "next/server";

import { successResponse, withErrorHandler } from "@/lib/api-middleware";
import { platformProposalSummary, readPlatformChange } from "@/lib/platform-changes.server";
import { platformRequestIdentity } from "@/lib/platform-http.server";
import { platformMcpRequestIdentity } from "@/lib/platform-mcp/request-identity.server";

export const GET = withErrorHandler(async (
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) => {
  const identity = await platformRequestIdentity(request);
  const { id } = await context.params;
  const proposal = await readPlatformChange(id, identity.actor, { ...identity, request });
  const botReview = platformMcpRequestIdentity(request)?.botReview;
  const response = successResponse(!botReview?.shared && identity.session.authMethod === "session"
    ? proposal : platformProposalSummary(proposal, !botReview?.shared));
  response.headers.set("Cache-Control", "no-store");
  return response;
});
