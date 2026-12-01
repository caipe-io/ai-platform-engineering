import type { NextRequest } from "next/server";

import { ApiError, successResponse, withErrorHandler } from "@/lib/api-middleware";
import { MAX_NOTIFICATION_ID_LENGTH } from "@/lib/notifications/envelope";
import { readNotificationJson } from "@/lib/notifications/http.server";
import { notificationUser } from "@/lib/notifications/request-user.server";
import { isNotificationFollowType } from "@/lib/notifications/resource-follows";
import { listFollowedResourceIds, listFollowedResources, setResourceFollow } from "@/lib/notifications/resource-follows.server";

export const GET = withErrorHandler(async (request: NextRequest) => {
  const { subject, user } = await notificationUser(request);
  const type = request.nextUrl.searchParams.get("type");
  if (!isNotificationFollowType(type)) throw new ApiError("Unknown follow resource type", 400);
  if (request.nextUrl.searchParams.get("details") === "true") {
    const resources = await listFollowedResources(subject, type, user.email);
    return successResponse({ resources });
  }
  const ids = await listFollowedResourceIds(subject, type);
  return successResponse({ ids });
});

export const PATCH = withErrorHandler(async (request: NextRequest) => {
  const { subject } = await notificationUser(request);
  const { type, id, enabled } = await readNotificationJson(request);
  if (
    !isNotificationFollowType(type) ||
    typeof id !== "string" || id.length > MAX_NOTIFICATION_ID_LENGTH || !id.trim() ||
    typeof enabled !== "boolean"
  ) {
    throw new ApiError("A resource type, ID, and enabled boolean are required", 400);
  }
  await setResourceFollow(subject, { type, id: id.trim() }, enabled);
  return successResponse({ enabled });
});
