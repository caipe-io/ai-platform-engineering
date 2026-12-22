import type { NextRequest } from "next/server";

import { successResponse, withErrorHandler } from "@/lib/api-middleware";
import {
  getWritablePlatformResource,
  parsePlatformOperation,
  parsePlatformResourceId,
  parsePlatformResourceKind,
  requirePlatformCreateAccess,
} from "@/lib/platform-changes.server";
import { platformJsonBody, platformRequestIdentity } from "@/lib/platform-http.server";

export const POST = withErrorHandler(async (request: NextRequest) => {
  const { user, session } = await platformRequestIdentity(request);
  const body = await platformJsonBody(request);
  const kind = parsePlatformResourceKind(body.kind);
  const operation = parsePlatformOperation(body.operation);
  if (operation === "create") {
    await requirePlatformCreateAccess(kind, session, body);
    return successResponse({ allowed: true, kind, operation });
  }
  const resourceId = parsePlatformResourceId(body.resource_id);
  await getWritablePlatformResource(kind, resourceId, user, session, request);
  return successResponse({ allowed: true, kind, operation, resource_id: resourceId });
});
