/**
 * GET /api/llm-gateway/capabilities — which gateway management controls the UI may show.
 *
 * Any signed-in user may read it: the capability set is not principal-scoped, and end-user
 * budget views need it too. Principal-scoped adapter routes (limits, usage) add their own
 * OpenFGA checks. Scoped catalog credentials are rejected.
 */
import { NextRequest } from "next/server";

import { ApiError, getAuthFromBearerOrSession, successResponse, withErrorHandler } from "@/lib/api-middleware";
import { getLlmGatewayAdapter, LLM_GATEWAY_CAPABILITIES } from "@/lib/llm-gateway";

export const GET = withErrorHandler(async (request: NextRequest) => {
  const { session } = await getAuthFromBearerOrSession(request);
  if (session.principalType === "catalog_api_key" || session.principalType === "skills_api_key") {
    throw new ApiError("Scoped catalog credentials are not authorized for this route.", 403, "SCOPED_CREDENTIAL_NOT_ALLOWED");
  }
  const adapter = getLlmGatewayAdapter();
  const supported = adapter.capabilities();
  return successResponse({
    adapter: adapter.name,
    capabilities: LLM_GATEWAY_CAPABILITIES.filter((capability) => supported.has(capability)),
  });
});
