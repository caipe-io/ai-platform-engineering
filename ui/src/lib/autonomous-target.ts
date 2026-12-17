// The scheduler dispatches to Dynamic Agents. A usable interactive agent
// may instead rely on an SDK harness and have no Dynamic Agents model.
export interface AutonomousTarget {
  enabled?: boolean;
  model?: { id?: unknown; provider?: unknown } | null;
  model_id?: unknown;
  model_provider?: unknown;
}

export const targetProjection = {
  enabled: 1, "model.id": 1, "model.provider": 1, model_id: 1, model_provider: 1,
};

function nonblank(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

export function supportsAutonomous(target: AutonomousTarget | null): boolean {
  if (!target || target.enabled === false) return false;
  if (target.model != null) return nonblank(target.model.id) && nonblank(target.model.provider);
  // Match DynamicAgentConfigBase._migrate_model_fields for older documents.
  return nonblank(target.model_id) && (target.model_provider == null || nonblank(target.model_provider));
}
