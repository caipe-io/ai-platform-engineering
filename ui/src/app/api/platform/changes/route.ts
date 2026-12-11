import type { NextRequest } from "next/server";

import { successResponse, withErrorHandler } from "@/lib/api-middleware";
import { createPlatformChange, platformProposalSummary, validatePlatformChangeInput } from "@/lib/platform-changes.server";
import { platformJsonBody, platformRequestIdentity } from "@/lib/platform-http.server";

export const POST = withErrorHandler(async (request: NextRequest) => {
  const identity = await platformRequestIdentity(request);
  const change = validatePlatformChangeInput(await platformJsonBody(request));
  const proposal = await createPlatformChange({ ...identity, ...change, request });
  const response = successResponse(platformProposalSummary(proposal), 201);
  response.headers.set("Cache-Control", "no-store");
  return response;
});
