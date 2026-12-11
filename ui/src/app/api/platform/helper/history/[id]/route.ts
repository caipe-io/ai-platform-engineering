import { NextResponse, type NextRequest } from "next/server";

import { withErrorHandler } from "@/lib/api-middleware";
import { readHelperHistory, readHelperHistoryTitle, requireHelperSession } from "@/lib/platform-helper-history.server";

export const GET = withErrorHandler(async (
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) => {
  const { actor } = await requireHelperSession(request);
  const { id } = await context.params;
  const read = request.nextUrl.searchParams.get("view") === "title" ? readHelperHistoryTitle : readHelperHistory;
  return NextResponse.json(await read(actor.subject, id), {
    headers: { "Cache-Control": "private, no-store" },
  });
});
