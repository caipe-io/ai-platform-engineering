import type { NextRequest } from "next/server";

import { ApiError, successResponse, withErrorHandler } from "@/lib/api-middleware";
import { getConfig } from "@/lib/config";
import { getRagServerUrl } from "@/lib/rag-source-ingestion.server";
import {
  RAG_MIGRATION_FAILURES,
  RAG_MIGRATION_REASONS,
  RAG_MIGRATION_STAGES,
  RAG_MIGRATION_STATES,
  type RagStorageMigrationStatus,
} from "@/types/rag-storage-migration";

import { requireMigrationAdmin } from "../_lib";

const MIGRATION_PATH = "/v1/admin/migrations/redis-to-mongo";
const UNCONFIGURED: RagStorageMigrationStatus = { state: "unconfigured", writes_paused: false };

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && values.some((entry) => entry === value);
}

function readMigrationStatus(payload: unknown): RagStorageMigrationStatus {
  if (!payload || typeof payload !== "object" ||
      !("state" in payload) || !isOneOf(RAG_MIGRATION_STATES, payload.state) ||
      !("writes_paused" in payload) || typeof payload.writes_paused !== "boolean") {
    throw new ApiError("RAG returned an invalid migration status.", 502, "RAG_MIGRATION_INVALID_RESPONSE");
  }
  const status: RagStorageMigrationStatus = { state: payload.state, writes_paused: payload.writes_paused };
  if ("stage" in payload && isOneOf(RAG_MIGRATION_STAGES, payload.stage)) status.stage = payload.stage;
  if ("reason" in payload && isOneOf(RAG_MIGRATION_REASONS, payload.reason)) status.reason = payload.reason;
  if ("failure_code" in payload && isOneOf(RAG_MIGRATION_FAILURES, payload.failure_code)) {
    status.failure_code = payload.failure_code;
  }
  if ("verified_records" in payload && typeof payload.verified_records === "number" &&
      Number.isSafeInteger(payload.verified_records) && payload.verified_records >= 0) {
    status.verified_records = payload.verified_records;
  }
  if ("verified_at" in payload && typeof payload.verified_at === "string" &&
      Number.isFinite(Date.parse(payload.verified_at))) {
    status.verified_at = new Date(payload.verified_at).toISOString();
  }
  return status;
}

function migrationHandler(method: "GET" | "POST") {
  const handle = withErrorHandler(async (request: NextRequest) => {
    const { session } = await requireMigrationAdmin(request);
    if (session.authMethod !== "session" || session.principalType !== "oidc_user" ||
        session.isServiceAccount || !session.sub || !session.accessToken) {
      throw new ApiError("Sign in with an administrator account to manage the RAG migration.", 403, "RAG_MIGRATION_SESSION_REQUIRED");
    }
    if (!getConfig("ragEnabled")) {
      if (method === "GET") return successResponse(UNCONFIGURED);
      throw new ApiError("RAG is disabled.", 409, "RAG_MIGRATION_NOT_READY");
    }

    let body: string | undefined;
    if (method === "POST") {
      const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
      if (contentType !== "application/json") {
        throw new ApiError("JSON confirmation is required.", 415, "RAG_MIGRATION_CONFIRMATION_REQUIRED");
      }
      const confirmation = await request.json().catch(() => null);
      if (confirmation?.legacy_writers_stopped !== true || confirmation?.backup_verified !== true) {
        throw new ApiError("Confirm that legacy writers are stopped and the backup is verified.", 400, "RAG_MIGRATION_CONFIRMATION_REQUIRED");
      }
      body = JSON.stringify({ legacy_writers_stopped: true, backup_verified: true });
    }

    let response: Response;
    try {
      response = await fetch(`${getRagServerUrl().replace(/\/+$/, "")}${MIGRATION_PATH}`, {
        method,
        headers: {
          Authorization: `Bearer ${session.accessToken}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body,
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      throw new ApiError("The RAG migration service is temporarily unavailable.", 503, "RAG_MIGRATION_UNAVAILABLE");
    }
    if (method === "GET" && response.status === 404) return successResponse(UNCONFIGURED);
    if (response.status === 401 || response.status === 403) {
      throw new ApiError("RAG administrator access is required.", response.status, "RAG_MIGRATION_ADMIN_REQUIRED");
    }
    if (response.status === 409) {
      throw new ApiError("The RAG migration is not ready. Refresh its status and check the prerequisites.", 409, "RAG_MIGRATION_NOT_READY");
    }
    if (response.status !== (method === "POST" ? 202 : 200)) {
      throw new ApiError("The RAG migration service is temporarily unavailable.", 503, "RAG_MIGRATION_UNAVAILABLE");
    }
    const snapshot = readMigrationStatus(await response.json().catch(() => null));
    return successResponse(snapshot, response.status);
  });

  return async (request: NextRequest) => {
    const response = await handle(request, undefined);
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  };
}

export const GET = migrationHandler("GET");
export const POST = migrationHandler("POST");
