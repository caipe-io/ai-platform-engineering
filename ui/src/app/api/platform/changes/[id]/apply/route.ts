import type { NextRequest } from "next/server";

import { ApiError, successResponse, withErrorHandler } from "@/lib/api-middleware";
import { applyPlatformChange, requirePlatformBrowserApproval } from "@/lib/platform-changes.server";
import { platformJsonBody, platformRequestIdentity } from "@/lib/platform-http.server";

export const POST = withErrorHandler(async (
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) => {
  const identity = await platformRequestIdentity(request);
  requirePlatformBrowserApproval(request, identity.session);
  const body = await platformJsonBody(request);
  if (body.confirmed !== true) throw new ApiError("Review and confirm the proposal first", 400);
  const { id } = await context.params;
  const response = successResponse(await applyPlatformChange({ ...identity, changeId: id, request }));
  response.headers.set("Cache-Control", "no-store");
  return response;
});
