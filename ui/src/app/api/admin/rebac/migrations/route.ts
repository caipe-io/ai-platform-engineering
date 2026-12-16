import { NextRequest } from "next/server";

import { ApiError, successResponse, withErrorHandler } from "@/lib/api-middleware";
import { listReleaseMigrations } from "@/lib/rbac/migrations/registry";

import { requireMigrationAdmin } from "./_lib";
import { requestRagMigration } from "./rag-storage/_client";

export const GET = withErrorHandler(async (request: NextRequest) => {
  const { session } = await requireMigrationAdmin(request);
  const includeCompleted = request.nextUrl.searchParams.get("include_completed") === "true";
  // Older clients assume every implemented row is safe to plan and bulk apply.
  if (request.nextUrl.searchParams.get("include_guided") !== "true") {
    const response = successResponse(await listReleaseMigrations({ includeCompleted }));
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  }
  // The guided row is a read-only projection outside the schema registry.
  let transportError = false;
  const [list, rag] = await Promise.all([
    listReleaseMigrations({ includeCompleted }),
    requestRagMigration(session).catch((error: unknown) => {
      transportError = error instanceof ApiError && error.code === "RAG_ADMIN_TRANSPORT";
      return null;
    }),
  ]);
  const result = { ...list, rag_check_failed: !rag };
  if (rag && rag.state !== "unconfigured" && rag.state !== "not_needed") {
    const completed = rag.state === "verified" || rag.state === "live";
    const entry = {
      id: "redis-to-mongo",
      title: "RAG storage migration",
      description: "Copy and verify legacy RAG Redis data in MongoDB.",
      kind: "guided",
      status: completed ? "completed" : rag.state === "running" || rag.state === "failed" ? rag.state : "not_started",
      required: true,
      implemented: true,
      rag_state: rag.state,
      verified_records: rag.verified_records,
      last_run_at: rag.verified_at,
    };
    const response = successResponse({
      ...result,
      migrations: completed && !includeCompleted ? list.migrations : [entry, ...list.migrations],
      completed_migrations: completed ? [entry, ...list.completed_migrations] : list.completed_migrations,
    });
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  }
  const response = successResponse({ ...result, rag_transport_error: transportError });
  response.headers.set("Cache-Control", "private, no-store");
  return response;
});
