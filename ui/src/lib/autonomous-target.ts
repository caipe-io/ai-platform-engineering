import { getCollection } from "@/lib/mongodb";
import { connectionProviderDefinition } from "@/lib/model-connections";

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

function supported(provider: unknown): boolean {
  if (typeof provider !== "string") return false;
  const value = provider.trim().toLowerCase().replaceAll("_", "-");
  const definition = connectionProviderDefinition(value);
  // Match llm_wrapper.providers rather than accepting arbitrary UI aliases.
  return !!definition && (definition.id === value || value === "bedrock" || value === "openai-compatible");
}

// Dynamic Agents only falls back to a registered connection for a missing
// legacy provider. A bare llm_models entry cannot supply a runtime provider.
export async function schedulableTargets<T extends AutonomousTarget>(targets: T[]): Promise<T[]> {
  const direct = new Set<T>();
  const unresolved = new Map<T, string>();
  for (const target of targets) {
    if (target.enabled === false) continue;
    const legacy = target.model === undefined;
    const id = legacy ? target.model_id : target.model?.id;
    const provider = legacy ? target.model_provider : target.model?.provider;
    if (typeof id !== "string" || !id.trim()) continue;
    if (!(legacy && provider === undefined) && (typeof provider !== "string" || !provider.trim())) continue;
    // Removed registry IDs must never be reinterpreted as deployment models.
    if (supported(provider) && !/^[0-9a-fA-F-]{36}-[0-9a-f]{16}$/.test(id)) direct.add(target);
    else unresolved.set(target, id);
  }
  if (!unresolved.size) return targets.filter(target => direct.has(target));
  const models = await getCollection<{ _id: string; connection_id?: string }>("llm_models");
  const rows = await models.find(
    { _id: { $in: [...new Set(unresolved.values())] }, status: { $ne: "deleted" } },
    { projection: { _id: 1, connection_id: 1 } },
  ).toArray();
  const registered = new Map(rows.flatMap(row =>
    typeof row.connection_id === "string" && row.connection_id ? [[row._id, row.connection_id] as const] : []));
  if (!registered.size) return targets.filter(target => direct.has(target));
  const connections = await getCollection<{ _id: string; provider: string; state: string }>("llm_model_connections");
  const ready = await connections.find(
    { _id: { $in: [...new Set(registered.values())] }, state: "ready" },
    { projection: { _id: 1, provider: 1 } },
  ).toArray();
  const valid = new Set(ready.filter(row => supported(row.provider)).map(row => row._id));
  return targets.filter(target => direct.has(target) || valid.has(registered.get(unresolved.get(target) ?? "") ?? ""));
}
