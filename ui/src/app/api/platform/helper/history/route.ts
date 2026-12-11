import { NextResponse, type NextRequest } from "next/server";

import { ApiError, withErrorHandler } from "@/lib/api-middleware";
import { listHelperHistory, requireHelperSession } from "@/lib/platform-helper-history.server";

export const GET = withErrorHandler(async (request: NextRequest) => {
  const { actor } = await requireHelperSession(request);
  const page = Number(request.nextUrl.searchParams.get("page") ?? 1);
  if (!Number.isInteger(page) || page < 1 || page > 10_000) throw new ApiError("Invalid history page.", 400);
  return NextResponse.json(await listHelperHistory(actor.subject, page), {
    headers: { "Cache-Control": "private, no-store" },
  });
});
