import { projectAgentAppIdentity } from "@/lib/agentic-apps/agent-catalog";
import { filterAgentsByOwnershipScopeForSession } from "@/lib/rbac/agent-ownership-scope";
import { listUserTeamSlugs } from "@/lib/rbac/openfga-team-membership";
import { getPlatformDefaultAgentId } from "@/lib/rbac/platform-default";
import { filterResourcesByPermission, type ResourceAuthzSession } from "@/lib/rbac/resource-authz";
import type { AgentCatalogRelationship, DynamicAgentConfig } from "@/types/dynamic-agent";

export async function filterVisibleCatalogAgents<T extends DynamicAgentConfig>(
  session: ResourceAuthzSession,
  candidates: T[],
  options: { availableOnly?: boolean; defaultAgentId?: string | null } = {},
): Promise<T[]> {
  const defaultAgentId = options.defaultAgentId === undefined
    ? await getPlatformDefaultAgentId()
    : options.defaultAgentId;
  const scoped = await filterAgentsByOwnershipScopeForSession(session, candidates, defaultAgentId);
  const visible = await filterResourcesByPermission(session, scoped, {
    type: "agent",
    action: options.availableOnly ? "use" : "discover",
    id: (agent) => String(agent._id),
  });
  return projectAgentAppIdentity(visible, { ...session }, { availableOnly: options.availableOnly });
}

export async function getAgentCatalogRelationships(
  session: ResourceAuthzSession,
  agents: DynamicAgentConfig[],
): Promise<Map<string, { relationship: AgentCatalogRelationship; createdByYou: boolean }>> {
  if (!agents.length) return new Map();
  const subject = typeof session.sub === "string" ? session.sub.trim() : "";
  const email = session.user?.email?.trim().toLowerCase();
  const teams = new Set<string>();
  if (subject && !session.isServiceAccount && agents.some(agent => agent.owner_team_slug || agent.shared_with_teams?.length)) {
    try {
      for (const team of await listUserTeamSlugs({ subject })) teams.add(team);
    } catch (error) {
      console.warn("[AgentCatalog] Could not label team relationships:", error instanceof Error ? error.message : "Unknown error");
    }
  }

  return new Map(agents.map((agent) => {
    const ownerSubject = typeof agent.owner_subject === "string" ? agent.owner_subject.trim() : "";
    const legacyOwner = typeof agent.owner_id === "string" ? agent.owner_id.trim() : "";
    const createdByYou = agent.config_driven !== true && !session.isServiceAccount && Boolean(subject && (ownerSubject
      ? ownerSubject === subject
      : legacyOwner === subject || (email && legacyOwner?.toLowerCase() === email)));
    const personalOwner = createdByYou && !agent.owner_team_slug && agent.visibility !== "global";
    const relationship: AgentCatalogRelationship = personalOwner ? "owner"
      : agent.owner_team_slug && teams.has(agent.owner_team_slug) ? "team_owner"
      : Array.isArray(agent.shared_with_teams) && agent.shared_with_teams.some(team => teams.has(team)) ? "team_shared"
      : agent.visibility === "global" ? "global"
      : "available";
    return [String(agent._id), { relationship, createdByYou }];
  }));
}
