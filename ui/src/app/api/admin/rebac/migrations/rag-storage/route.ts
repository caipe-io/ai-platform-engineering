import type { NextRequest } from "next/server";

import { ApiError, successResponse, withErrorHandler } from "@/lib/api-middleware";

import { requireMigrationAdmin } from "../_lib";
import { requestRagMigration } from "./_client";

function migrationHandler(method: "GET" | "POST") {
  const handle = withErrorHandler(async (request: NextRequest) => {
    const { session } = await requireMigrationAdmin(request);
    let body: string | undefined;
    if (method === "POST") {
      const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
      if (contentType !== "application/json") {
        throw new ApiError("JSON confirmation is required.", 415, "RAG_MIGRATION_CONFIRMATION_REQUIRED");
      }
      const confirmation = await request.json().catch(() => null);
      if (confirmation?.action === "stop" && Object.keys(confirmation).length === 2 &&
          typeof confirmation.run_id === "string" && /^[0-9a-f]{32}$/.test(confirmation.run_id)) {
        body = JSON.stringify({ action: "stop", run_id: confirmation.run_id });
      } else if (confirmation?.action === "drain" && Object.keys(confirmation).length === 1) {
        body = JSON.stringify({ action: "drain" });
      } else if (confirmation?.backup_verified === true && Object.keys(confirmation).length === 2 &&
          typeof confirmation.drain_id === "string" && /^[0-9a-f]{32}$/.test(confirmation.drain_id)) {
        body = JSON.stringify({ backup_verified: true, drain_id: confirmation.drain_id });
      } else {
        throw new ApiError("Choose a maintenance action or confirm the external backup.", 400, "RAG_MIGRATION_CONFIRMATION_REQUIRED");
      }
    }

    return successResponse(await requestRagMigration(session, body), method === "POST" ? 202 : 200);
  });

  return async (request: NextRequest) => {
    const response = await handle(request, undefined);
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  };
}

export const GET = migrationHandler("GET");
export const POST = migrationHandler("POST");
