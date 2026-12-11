import type { NextRequest } from "next/server";

import { successResponse, withErrorHandler } from "@/lib/api-middleware";
import { cancelPlatformChange } from "@/lib/platform-changes.server";
import { platformRequestIdentity } from "@/lib/platform-http.server";

export const POST = withErrorHandler(async (
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) => {
  const { actor } = await platformRequestIdentity(request);
  const { id } = await context.params;
  return successResponse(await cancelPlatformChange(id, actor));
});
