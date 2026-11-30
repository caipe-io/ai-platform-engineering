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
import { agenticAppUserContextFromSession } from "@/lib/agentic-apps/access";
import { projectAgentAppIdentity } from "@/lib/agentic-apps/agent-catalog";
import { getCollection } from "@/lib/mongodb";
import { filterAgentsByOwnershipScopeForSession } from "@/lib/rbac/agent-ownership-scope";
import { baselineMemberTuples,getBaselineFgaProfile } from "@/lib/rbac/baseline-access";
import { isUnsafeRbacBypassEnabled } from "@/lib/rbac/bypass";
import { writeOpenFgaTuples } from "@/lib/rbac/openfga";
import { filterResourcesByPermission, subjectFromSession } from "@/lib/rbac/resource-authz";
import { envTtlMs, withRouteResponseCache } from "@/lib/server-response-cache";
import type { DynamicAgentConfig } from "@/types/dynamic-agent";
import { NextRequest } from "next/server";

const COLLECTION_NAME = "dynamic_agents";
const OPENFGA_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._~@|*+=,/-]{0,191}$/;
type AgentSession = Awaited<ReturnType<typeof getAuthFromBearerOrSession>>["session"];

function normalizeDefaultAgentId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed && OPENFGA_ID_PATTERN.test(trimmed) ? trimmed : null;
}

async function ensureBaselineAccess(session: { sub?: unknown }): Promise<void> {
  if (typeof session.sub !== "string" || !session.sub.trim()) return;
  try {
    const profile = await getBaselineFgaProfile();
    await writeOpenFgaTuples({
      // Privileged baseline ownership belongs to login reconciliation. A read
      // repair must never manufacture an independent administrator grant.
      writes: baselineMemberTuples(session.sub.trim(), profile),
      deletes: [],
    });
  } catch (error) {
    console.warn(
      "[DynamicAgentsAvailable] Failed to reconcile baseline OpenFGA grants:",
      error instanceof Error ? error.message : String(error)
    );
  }
}

async function resolveConfiguredDefaultAgentId(): Promise<string | null> {
  const config = await getCollection<{ default_agent_id?: unknown }>("platform_config");
  const doc = await config.findOne({ _id: "platform_settings" } as never);
  return (
    normalizeDefaultAgentId(doc?.default_agent_id) ??
    normalizeDefaultAgentId(process.env.DEFAULT_AGENT_ID)
  );
}

async function ensureConfiguredDefaultAgentGrant(defaultAgentId: string | null): Promise<void> {
  if (!defaultAgentId) return;
  try {
    await writeOpenFgaTuples({
      writes: [{ user: "user:*", relation: "user", object: `agent:${defaultAgentId}` }],
      deletes: [],
    });
  } catch (error) {
    console.warn(
      "[DynamicAgentsAvailable] Failed to reconcile default-agent OpenFGA grant:",
      error instanceof Error ? error.message : String(error)
    );
  }
}

/**
 * Keep the wildcard `user:* user agent:<id>` "everyone can use" grant in
 * sync with each agent's visibility at list time. Global agents get the
 * grant written; non-global agents get it *revoked* — except the platform
 * default agent, which legitimately keeps the wildcard regardless of its
 * own visibility (that is what "default for new chats" means).
 *
 * Self-healing by design: deletes for agents that never had the wildcard
 * are dropped by `filterTupleDiff` (it only emits a delete when the tuple
 * actually resolves), so this is safe to run on every request and cleans
 * up agents that were demoted from `global → team` before the POST/PUT
 * reconcile started carrying the global-access flags.
 */
async function ensureAllUsersAgentGrants(
  agents: DynamicAgentConfig[],
  defaultAgentId: string | null,
): Promise<void> {
  const writes = new Map<string, { user: string; relation: "user"; object: string }>();
  const deletes = new Map<string, { user: string; relation: "user"; object: string }>();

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

  if (writes.size === 0 && deletes.size === 0) return;

  try {
    await writeOpenFgaTuples({
      writes: Array.from(writes.values()),
      deletes: Array.from(deletes.values()),
    });
  } catch (error) {
    console.warn(
      "[DynamicAgentsAvailable] Failed to reconcile global-agent OpenFGA grants:",
      error instanceof Error ? error.message : String(error)
    );
  }
}

/**
 * GET /api/dynamic-agents/available
 * List dynamic agents available for the current user to chat with.
 */
export const GET = withErrorHandler(async (request: NextRequest) => {
  const { session } = await getAuthFromBearerOrSession(request);
  const freshMs = envTtlMs("DYNAMIC_AGENTS_AVAILABLE_CACHE_TTL_MS", 10_000);
  let cacheable = true;
  const compute = () => getAvailableAgents(session, () => { cacheable = false; });
  if (freshMs === 0 || isUnsafeRbacBypassEnabled()) return compute();
  const subject = subjectFromSession(session);
  if (!subject) return compute();
  const { role, roles } = agenticAppUserContextFromSession(session);
  return withRouteResponseCache(request, {
    namespace: "dynamic-agents.available",
    freshMs,
    maxEntries: 512,
  }, {
    subject,
    role,
    roles: [...roles].sort(),
    org: session.org,
    principalType: session.principalType,
    authMethod: session.authMethod,
    authorizedParty: session.authorizedParty,
    serviceAccountClientId: session.serviceAccountClientId,
    scopes: [...(session.authScopes ?? [])].sort(),
  }, compute, { cacheableResponse: () => cacheable });
});

async function getAvailableAgents(session: AgentSession, markUncacheable: () => void) {
  await ensureBaselineAccess(session);

  const collection = await getCollection<DynamicAgentConfig>(COLLECTION_NAME);
  let defaultAgentId: string | null = null;
  try {
    defaultAgentId = await resolveConfiguredDefaultAgentId();
  } catch (error) {
    markUncacheable();
    console.warn(
      "[DynamicAgentsAvailable] Failed to resolve configured default agent:",
      error instanceof Error ? error.message : String(error),
    );
  }
  await ensureConfiguredDefaultAgentGrant(defaultAgentId);

  const agents = await collection
    .find({ enabled: true })
    .sort({ name: 1 })
    .toArray();
  await ensureAllUsersAgentGrants(agents, defaultAgentId);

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
  // Authorization adapters can fail closed with an empty set.
  if (scopedAgents.length > 0 && visibleAgents.length === 0) markUncacheable();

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

  return successResponse(normalizedAgents);
}
