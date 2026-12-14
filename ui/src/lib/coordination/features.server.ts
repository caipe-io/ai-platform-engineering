import { getCollection } from "@/lib/mongodb";
import { PLATFORM_CONFIG_ID } from "@/lib/platform-default-agent";

export interface CoordinationFeatures {
  enabled: boolean;
  team: boolean;
  activity: boolean;
  /** Teammates played by CLI agents in operator-run sandboxes. */
  sandbox: boolean;
}

interface FeatureDocument {
  _id: string;
  agent_coordination?: Partial<CoordinationFeatures>;
}

/** Deployment settings are ceilings: runtime settings cannot override a disabled feature. */
export function coordinationDeploymentLimits(): CoordinationFeatures {
  const enabled = process.env.AGENT_COORDINATION_ENABLED !== "false";
  return {
    enabled,
    team: enabled && process.env.AGENT_TEAM_HANDOFFS_ENABLED !== "false",
    activity: enabled && process.env.AGENT_TEAM_ACTIVITY_ENABLED !== "false",
    sandbox: enabled && process.env.AGENT_TEAM_SANDBOX_ENABLED !== "false",
  };
}

/**
 * Agent Teams stay off until an administrator turns them on at runtime, so a new
 * deployment behaves as a plain chatbot. Team handoffs and activity follow the
 * main switch unless they are turned off separately. Sandbox teammates run a
 * model-backed coding agent, so they stay off until turned on explicitly.
 */
export function resolveCoordinationFeatures(settings?: Partial<CoordinationFeatures>): CoordinationFeatures {
  const limits = coordinationDeploymentLimits();
  const enabled = limits.enabled && settings?.enabled === true;
  return {
    enabled,
    team: enabled && limits.team && settings?.team !== false,
    activity: enabled && limits.activity && settings?.activity !== false,
    sandbox: enabled && limits.sandbox && settings?.sandbox === true,
  };
}

/** No process cache: each admission and queue delivery observes the current admin switches. */
export async function getCoordinationFeatures(): Promise<CoordinationFeatures> {
  const limits = coordinationDeploymentLimits();
  if (!limits.enabled) return limits;
  const document = await (await getCollection<FeatureDocument>("platform_config"))
    .findOne({ _id: PLATFORM_CONFIG_ID }, { projection: { agent_coordination: 1 } });
  return resolveCoordinationFeatures(document?.agent_coordination);
}
