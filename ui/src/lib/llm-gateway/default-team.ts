import { getCollection, isMongoDBConfigured } from "@/lib/mongodb";
import { isValidTeamSlug } from "@/lib/rbac/keycloak-admin";

export const DEFAULT_LLM_GATEWAY_TEAM = "platform";
const ACTOR = "llm-gateway-startup";

type Env = Record<string, string | undefined>;

/** Routing switch shared with Dynamic Agents. Anything other than "true" means off. */
export function isLlmGatewayEnabled(env: Env = process.env): boolean {
  return (env.LLM_GATEWAY_ENABLED ?? "").trim().toLowerCase() === "true";
}

/** Team charged for agents without `owner_team_slug`. An invalid slug fails loudly. */
export function getLlmGatewayDefaultTeam(env: Env = process.env): string {
  const slug = (env.LLM_GATEWAY_DEFAULT_TEAM ?? "").trim().toLowerCase() || DEFAULT_LLM_GATEWAY_TEAM;
  if (!isValidTeamSlug(slug)) {
    throw new Error(`LLM_GATEWAY_DEFAULT_TEAM "${slug}" is not a valid team slug`);
  }
  return slug;
}

/** The gateway `team_id` for an agent: its owning team, else the default team. */
export function resolveLlmGatewayTeam(
  agent: { owner_team_slug?: string | null },
  env: Env = process.env,
): string {
  const owner = agent.owner_team_slug?.trim().toLowerCase();
  return owner || getLlmGatewayDefaultTeam(env);
}

export interface DefaultTeamResult {
  status: "created" | "exists" | "skipped" | "failed";
  team_slug?: string;
  reason?: string;
}

/**
 * Make sure the default team exists in CAIPE while routing is enabled. Idempotent and
 * never throws, so a Mongo outage cannot block startup. The team is system managed so
 * the team APIs refuse to rename or delete it; an existing team is left unchanged.
 */
export async function ensureLlmGatewayDefaultTeam(
  env: Env = process.env,
  now: Date = new Date(),
): Promise<DefaultTeamResult> {
  if (!isLlmGatewayEnabled(env)) return { status: "skipped", reason: "LLM gateway routing is disabled" };
  if (!isMongoDBConfigured) return { status: "skipped", reason: "MongoDB is not configured" };

  let slug: string | undefined;
  try {
    slug = getLlmGatewayDefaultTeam(env);
    const teams = await getCollection("teams");
    const result = await teams.updateOne(
      { slug },
      {
        $setOnInsert: {
          name: slug === DEFAULT_LLM_GATEWAY_TEAM ? "Platform" : slug,
          slug,
          description: "Charged for LLM usage by agents without an owning team (LLM_GATEWAY_DEFAULT_TEAM).",
          source: "system",
          is_system_managed: true,
          status: "active",
          owner_id: ACTOR,
          created_by: ACTOR,
          updated_by: ACTOR,
          created_at: now,
          updated_at: now,
        },
      },
      { upsert: true },
    );
    return { status: result.upsertedCount > 0 ? "created" : "exists", team_slug: slug };
  } catch (error) {
    return { status: "failed", team_slug: slug, reason: error instanceof Error ? error.message : String(error) };
  }
}
