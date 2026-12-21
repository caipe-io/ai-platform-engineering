import type { NextRequest } from "next/server";

import { successResponse, withErrorHandler } from "@/lib/api-middleware";
import { listPlatformResources, parsePlatformResourceListInput } from "@/lib/platform-changes.server";
import { platformJsonBody, platformRequestIdentity } from "@/lib/platform-http.server";

export const POST = withErrorHandler(async (request: NextRequest) => {
  const identity = await platformRequestIdentity(request);
  const query = parsePlatformResourceListInput(await platformJsonBody(request));
  return successResponse(await listPlatformResources(request, query, identity));
});
