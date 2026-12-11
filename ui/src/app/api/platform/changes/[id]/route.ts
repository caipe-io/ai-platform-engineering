import type { NextRequest } from "next/server";

import { successResponse, withErrorHandler } from "@/lib/api-middleware";
import { platformProposalSummary, readPlatformChange } from "@/lib/platform-changes.server";
import { platformRequestIdentity } from "@/lib/platform-http.server";

export const GET = withErrorHandler(async (
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) => {
  const identity = await platformRequestIdentity(request);
  const { id } = await context.params;
  const proposal = await readPlatformChange(id, identity.actor, { ...identity, request });
  const response = successResponse(identity.session.authMethod === "session" ? proposal : platformProposalSummary(proposal));
  response.headers.set("Cache-Control", "no-store");
  return response;
});
