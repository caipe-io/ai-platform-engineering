/**
 * API route for fetching a single dynamic agent by ID.
 *
 * GET /api/dynamic-agents/agents/[id]
 * Returns the agent configuration if the user has access to it.
 */

import {
ApiError,
getAuthFromBearerOrSession,
successResponse,
withErrorHandler,
} from "@/lib/api-middleware";
import { normalizeLegacyDynamicAgentModel,readDynamicAgentConfig } from "@/lib/dynamic-agent-config.server";
import {
agentRowPermissionsOrDefault,
resolveAgentListPermissions,
} from "@/lib/rbac/resource-authz";
import type { DynamicAgentConfigWithPermissions } from "@/types/dynamic-agent";
import { NextRequest } from "next/server";

/**
 * GET /api/dynamic-agents/agents/[id]
 * Fetch a single dynamic agent by ID.
 * Returns 404 if not found or user doesn't have access.
 */
export const GET = withErrorHandler(
  async (
    request: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) => {
    const { id } = await context.params;

    if (!id) {
      throw new ApiError("Agent ID is required", 400);
    }

    const { session } = await getAuthFromBearerOrSession(request);
    const agent = normalizeLegacyDynamicAgentModel(await readDynamicAgentConfig(session, id));
    const resourceId = String(agent._id);
    const { rows } = await resolveAgentListPermissions(session, [resourceId]);
    const result: DynamicAgentConfigWithPermissions = {
      ...agent,
      permissions: agentRowPermissionsOrDefault(rows, resourceId),
    };
    return successResponse(result);
  }
);
