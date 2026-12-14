/**
 * API route for listing available dynamic agents for the current user.
 * 
 * This returns agents that the user can chat with:
 * - Global agents (visibility: 'global')
 * - Team agents for teams the user belongs to (owner or shared)
 * - Agents owned directly by the user
 * - The configured platform default agent
 * 
 * Only returns enabled agents.
 */

import {
  getAuthFromBearerOrSession,
  successResponse,
  withErrorHandler,
} from "@/lib/api-middleware";
import { projectAgentAppIdentity } from "@/lib/agentic-apps/agent-catalog";
import { getCollection } from "@/lib/mongodb";
import { filterAgentsByOwnershipScopeForSession } from "@/lib/rbac/agent-ownership-scope";
import { getBaselineFgaProfile } from "@/lib/rbac/baseline-access";
import { isUnsafeRbacBypassEnabled } from "@/lib/rbac/bypass";
import { repairMemberBaseline, repairReadGrants } from "@/lib/rbac/grant-repair";
import { filterResourcesByPermission } from "@/lib/rbac/resource-authz";
import type { CacheState } from "@/lib/server-cache";
import { envTtlMs } from "@/lib/server-response-cache";
import type { DynamicAgentConfig } from "@/types/dynamic-agent";
import { NextRequest } from "next/server";

const COLLECTION_NAME = "dynamic_agents";
const OPENFGA_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._~@|*+=,/-]{0,191}$/;

function normalizeDefaultAgentId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed && OPENFGA_ID_PATTERN.test(trimmed) ? trimmed : null;
}

async function resolveDefaultAgent() {
  const config = await getCollection<{ default_agent_id?: unknown; bff_cache_revision?: string }>("platform_config");
  const doc = await config.findOne({ _id: "platform_settings" } as never, {
    projection: { default_agent_id: 1, bff_cache_revision: 1 },
    readPreference: "primary",
  });
  return {
    id: normalizeDefaultAgentId(doc?.default_agent_id) ?? normalizeDefaultAgentId(process.env.DEFAULT_AGENT_ID),
    revision: doc?.bff_cache_revision,
  };
}

function wildcardGrants(agents: DynamicAgentConfig[], defaultAgentId: string | null) {
  const writes = new Map<string, { user: string; relation: "user"; object: string }>();
  const deletes = new Map<string, { user: string; relation: "user"; object: string }>();

  if (defaultAgentId) {
    writes.set(defaultAgentId, { user: "user:*", relation: "user", object: `agent:${defaultAgentId}` });
  }
  for (const agent of agents) {
    const agentId = normalizeDefaultAgentId(String(agent._id));
    if (!agentId) continue;
    const tuple = { user: "user:*", relation: "user" as const, object: `agent:${agentId}` };
    if (agent.visibility === "global") {
      writes.set(agentId, tuple);
    } else if (agentId !== defaultAgentId) {
      // Non-global and not the platform default: revoke any stale wildcard.
      deletes.set(agentId, tuple);
    }
  }

  return { writes: Array.from(writes.values()), deletes: Array.from(deletes.values()) };
}

/** Authorization depends on live ownership, OpenFGA and application policy. */
export const GET = withErrorHandler(async (request: NextRequest) => {
  const { session } = await getAuthFromBearerOrSession(request);
  const freshMs = isUnsafeRbacBypassEnabled() || request.nextUrl.searchParams.get("refresh") === "true"
    ? 0
    : envTtlMs("DYNAMIC_AGENTS_AVAILABLE_CACHE_TTL_MS", 10_000);
  const collection = await getCollection<DynamicAgentConfig>(COLLECTION_NAME);
  const agents = await collection.find({ enabled: true }).sort({ name: 1 }).toArray();
  const subject = !session.isServiceAccount && typeof session.sub === "string" ? session.sub.trim() : "";
  let memberState: CacheState | undefined = "hit";
  if (subject) {
    try {
      memberState = await repairMemberBaseline(subject, await getBaselineFgaProfile(), freshMs);
    } catch (error) {
      memberState = undefined;
      console.warn("[DynamicAgentsAvailable] Failed to reconcile member grants:", error);
    }
  }
  let wildcardState: CacheState | undefined;
  let defaultAgentId: string | null = null;
  try {
    const configured = await resolveDefaultAgent();
    defaultAgentId = configured.id;
    wildcardState = await repairReadGrants(
      "dynamic-agents.wildcard-repair",
      wildcardGrants(agents, defaultAgentId),
      freshMs,
      { configured, agents: agents.map(({ _id, updated_at }) => [_id, updated_at]) },
    );
  } catch (error) {
    // The default agent must retain its wildcard if the settings lookup fails.
    console.warn("[DynamicAgentsAvailable] Failed to reconcile public agent grants:", error);
  }

  const scopedAgents = await filterAgentsByOwnershipScopeForSession(
    session,
    agents,
    defaultAgentId,
  );

  const visibleAgents = await filterResourcesByPermission(session, scopedAgents, {
    type: "agent",
    action: "use",
    id: (agent) => String(agent._id),
  });

  // Normalize legacy model_id/model_provider → model
  const normalizedAgents = projectAgentAppIdentity(visibleAgents, session, { availableOnly: true }).map((agent) => {
    const doc = agent as unknown as Record<string, unknown>;
    if (doc.model_id && !doc.model) {
      doc.model = { id: doc.model_id, provider: doc.model_provider || "unknown" };
      delete doc.model_id;
      delete doc.model_provider;
    }
    return doc;
  });

  const response = successResponse(normalizedAgents);
  if (freshMs && memberState && wildcardState) {
    response.headers.set("x-caipe-cache", memberState === "hit" ? wildcardState : memberState);
  }
  return response;
});
