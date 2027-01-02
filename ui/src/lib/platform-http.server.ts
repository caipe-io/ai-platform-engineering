import type { NextRequest } from "next/server";

import { ApiError, getAuthFromBearerOrSession } from "@/lib/api-middleware";
import { readBodyWithLimit } from "@/lib/request-body";
import {
  platformActor,
  requirePlatformMcpEnabled,
  requirePlatformSameOrigin,
} from "@/lib/platform-changes.server";

export async function platformRequestIdentity(request: NextRequest) {
  requirePlatformMcpEnabled();
  const auth = request.headers.get("authorization");
  if (auth !== null && !/^Bearer \S+$/.test(auth)) {
    throw new ApiError("A valid bearer token is required", 401);
  }
  const identity = await getAuthFromBearerOrSession(request, { strictOidcBearer: true });
  if (identity.session.authMethod === "session" && request.method !== "GET") {
    requirePlatformSameOrigin(request);
  }
  return { ...identity, actor: platformActor(identity.user, identity.session) };
}

export async function platformJsonBody(request: Request, maxBytes = 72 * 1024): Promise<Record<string, unknown>> {
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    throw new ApiError("Content-Type must be application/json", 415);
  }
  const bytes = await readBodyWithLimit(request, maxBytes);
  if (!bytes) throw new ApiError("Platform request body exceeds the " + maxBytes / 1024 + " KiB limit", 413);
  let input: unknown;
  try {
    input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new ApiError("Request body must contain valid JSON", 400);
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ApiError("Request body must be a JSON object", 400);
  }
  return input as Record<string, unknown>;
}
