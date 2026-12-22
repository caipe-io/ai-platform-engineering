import { NextResponse, type NextRequest } from "next/server";

import { ApiError, getAuthFromBearerOrSession, withErrorHandler } from "@/lib/api-middleware";
import { opaqueSecretDigest } from "@/lib/auth/opaque-secret";
import { getCollection } from "@/lib/mongodb";
import { platformMcpOrigin } from "@/lib/platform-mcp/config";
import { describeHelperPage } from "@/lib/platform-mcp/helper-page-description.server";
import { readPlatformHelperEnabled } from "@/lib/platform-mcp/helper-settings.server";

interface AdmittedPageTurn {
  _id: string;
  bearer_hash: string;
  subject: string;
  admitted_at: Date;
  expires_at: Date;
  page_id: string;
  page_queries: number;
}

const unavailable = () => new ApiError("Current page details are unavailable for this helper turn.", 404);

export const POST = withErrorHandler(async (request: NextRequest) => {
  const origin = platformMcpOrigin();
  const bearer = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  const ticket = request.headers.get("x-caipe-helper-turn");
  if (!origin || !bearer || !ticket || !/^[a-f0-9]{64}$/.test(ticket)) throw unavailable();

  const auth = await getAuthFromBearerOrSession(request, { strictOidcBearer: true, requireDirectOidcUser: true });
  const { session } = auth;
  if (session.authMethod !== "bearer" || session.principalType !== "oidc_user" ||
      session.isServiceAccount || session.isAuthorized !== true || !session.sub ||
      !process.env.OIDC_CLIENT_ID || session.authorizedParty !== process.env.OIDC_CLIENT_ID) throw unavailable();

  if (!(await readPlatformHelperEnabled())) throw unavailable();
  const turns = await getCollection<AdmittedPageTurn>("platform_helper_turn_tickets");
  const turn = await turns.findOneAndUpdate({
    _id: opaqueSecretDigest(ticket),
    bearer_hash: opaqueSecretDigest(bearer),
    subject: session.sub,
    admitted_at: { $type: "date" },
    expires_at: { $gt: new Date() },
    page_id: { $type: "string" },
    page_queries: { $lt: 2 },
  }, { $inc: { page_queries: 1 } });
  if (!turn) throw unavailable();

  return NextResponse.json(await describeHelperPage(turn.page_id, origin, auth, bearer), {
    headers: { "Cache-Control": "no-store" },
  });
});
