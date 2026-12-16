import type { NextRequest } from "next/server";

import {
  ApiError, getAuthFromBearerOrSession, requireRbacPermission, successResponse, withErrorHandler,
} from "@/lib/api-middleware";
import { getConfig } from "@/lib/config";
import { getRagServerUrl } from "@/lib/rag-source-ingestion.server";
import type { RagMaintenanceAction, RagMaintenanceStatus } from "@/types/rag-maintenance";

function validId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function readStatus(payload: unknown): RagMaintenanceStatus {
  if (payload && typeof payload === "object") {
    const { paused, pause_id, writers, commands, claims, jobs, queued } = payload as Record<string, unknown>;
    if (paused === false) return { paused };
    if (paused === true && validId(pause_id) && isCount(writers) && isCount(commands)
        && isCount(claims) && isCount(jobs) && isCount(queued)) {
      return { paused, pause_id, writers, commands, claims, jobs, queued };
    }
  }
  throw new ApiError("RAG returned an invalid maintenance status.", 502);
}

async function readAction(request: NextRequest): Promise<RagMaintenanceAction> {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new ApiError("JSON confirmation is required.", 415);
  }
  const input = await request.json().catch(() => null);
  if (input?.action === "pause" && Object.keys(input).length === 1) return { action: "pause" };
  if (input?.action === "resume" && Object.keys(input).length === 2 && validId(input.pause_id)) {
    return { action: "resume", pause_id: input.pause_id };
  }
  throw new ApiError("Confirm pause or resume the displayed pause.", 400);
}

const handle = withErrorHandler(async (request: NextRequest) => {
  const { user, session } = await getAuthFromBearerOrSession(request);
  if (user.role !== "admin" || session.authMethod !== "session" || session.principalType !== "oidc_user" ||
      session.isServiceAccount || !session.sub || !session.accessToken) {
    throw new ApiError("Sign in as a super administrator to manage RAG maintenance.", 403);
  }
  await requireRbacPermission(session, "admin_ui", "admin");
  if (!getConfig("ragEnabled")) throw new ApiError("RAG is disabled.", 409);

  const body = request.method === "POST" ? JSON.stringify(await readAction(request)) : undefined;
  const server = getRagServerUrl().replace(/\/+$/, "");
  let response: Response;
  try {
    response = await fetch(`${server}/v1/admin/maintenance`, {
      method: request.method,
      headers: { Authorization: `Bearer ${session.accessToken}`, ...(body && { "Content-Type": "application/json" }) },
      body,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    throw new ApiError("RAG maintenance is unavailable.", 503);
  }
  if (response.status !== 200) {
    const code = [401, 403, 404, 409].includes(response.status) ? response.status : 503;
    throw new ApiError("RAG maintenance is unavailable or its state changed.", code);
  }
  return successResponse(readStatus(await response.json().catch(() => null)));
});

export async function GET(request: NextRequest) {
  const response = await handle(request, undefined);
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}

export const POST = GET;
