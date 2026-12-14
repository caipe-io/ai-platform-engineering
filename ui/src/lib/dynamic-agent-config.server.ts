import { projectAgentAppIdentity } from "@/lib/agentic-apps/agent-catalog";
import { ApiError } from "@/lib/api-error";
import { getCollection } from "@/lib/mongodb";
import { filterResourcesByPermission, requireAgentPermission, type ResourceAuthzSession } from "@/lib/rbac/resource-authz";
import type { DynamicAgentConfig, SubAgentRef } from "@/types/dynamic-agent";
import { RAG_COLLECTION_ID_PATTERN, RAG_COLLECTIONS_COLLECTION, type RagCollection } from "@/types/rag-collection";
import type { Collection } from "mongodb";

/** The Agents detail page and assistive clients share the same read and app-visibility policy. */
export async function readDynamicAgentConfig(session: ResourceAuthzSession, id: string): Promise<DynamicAgentConfig> {
  const agents = await getCollection<DynamicAgentConfig>("dynamic_agents");
  const agent = await agents.findOne({ _id: id });
  if (!agent) throw new ApiError("Agent not found", 404);
  try {
    await requireAgentPermission(session, id, "read");
  } catch (error) {
    const statusCode = (error as { statusCode?: number } | null)?.statusCode;
    if (statusCode !== 403 && statusCode !== 404) throw error;
    throw new ApiError("Agent not found", 404);
  }
  const [projected] = projectAgentAppIdentity([agent], { ...session });
  if (!projected) throw new ApiError("Agent not found", 404);
  return projected;
}

export function normalizeLegacyDynamicAgentModel(agent: DynamicAgentConfig): DynamicAgentConfig {
  const modelId: unknown = Reflect.get(agent, "model_id");
  const modelProvider: unknown = Reflect.get(agent, "model_provider");
  if (agent.model || typeof modelId !== "string" || !modelId) return agent;
  const normalized = {
    ...agent,
    model: { id: modelId, provider: typeof modelProvider === "string" && modelProvider ? modelProvider : "unknown" },
  };
  Reflect.deleteProperty(normalized, "model_id");
  Reflect.deleteProperty(normalized, "model_provider");
  return normalized;
}

/** Check caller access and visibility constraints on an agent's delegation targets. */
export async function requireSubagentSelection(
  session: ResourceAuthzSession,
  parentVisibility: unknown,
  subagents: SubAgentRef[],
  collection: Collection<DynamicAgentConfig>,
): Promise<void> {
  for (const ref of subagents) {
    if (typeof ref?.agent_id !== "string" || !ref.agent_id) {
      throw new ApiError("Invalid subagent ID", 400);
    }
    await requireAgentPermission(session, ref.agent_id, "use");
    const subagent = await collection.findOne({ _id: { $eq: ref.agent_id } });
    if (!subagent) throw new ApiError(`Subagent "${ref.agent_id}" not found`, 400);
    if (parentVisibility === "global" && subagent.visibility !== "global") {
      throw new ApiError(`Global agents can only use global subagents. "${subagent.name}" is ${subagent.visibility}.`, 400);
    }
    if (parentVisibility === "team" && subagent.visibility !== "team" && subagent.visibility !== "global") {
      throw new ApiError(`Team agents can only use team or global subagents. "${subagent.name}" is ${subagent.visibility}.`, 400);
    }
  }
}

export function validateAgentTextFields(fields: Record<string, unknown>): void {
  for (const field of ["name", "system_prompt"]) {
    const value = fields[field];
    if (Object.hasOwn(fields, field) && (typeof value !== "string" || !value.trim())) {
      throw new ApiError(`${field} must be a non-empty string`, 400, "INVALID_AGENT_TEXT");
    }
  }
}

export function normalizeRagCollectionIds(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new ApiError(
      "rag_collection_ids must be an array of knowledge base ids",
      400,
      "INVALID_RAG_COLLECTION_IDS",
    );
  }
  if (value.length > 50) {
    throw new ApiError(
      "An agent cannot select more than 50 knowledge bases",
      400,
      "TOO_MANY_RAG_COLLECTIONS",
    );
  }
  const ids = new Set<string>();
  for (const item of value) {
    const id = typeof item === "string" ? item.trim() : "";
    if (!RAG_COLLECTION_ID_PATTERN.test(id)) {
      throw new ApiError(
        "rag_collection_ids must contain only valid knowledge base ids",
        400,
        "INVALID_RAG_COLLECTION_IDS",
      );
    }
    ids.add(id);
  }
  return [...ids];
}

export async function validateRagCollectionSelection(
  collectionIds: string[] | undefined,
  session: ResourceAuthzSession,
): Promise<void> {
  if (!collectionIds?.length) return;
  const collection = await getCollection<RagCollection>(
    RAG_COLLECTIONS_COLLECTION,
  );
  const existing = await collection
    .find({ _id: { $in: collectionIds } })
    .project({ _id: 1 })
    .toArray();
  const existingIds = new Set(existing.map((row) => row._id));
  const missing = collectionIds.filter((id) => !existingIds.has(id));
  if (missing.length > 0) {
    throw new ApiError(
      `These knowledge bases do not exist: ${missing.join(", ")}`,
      400,
      "RAG_COLLECTION_NOT_FOUND",
    );
  }
  const readable = await filterResourcesByPermission(
    session,
    collectionIds.map((id) => ({ id })),
    { type: "rag_collection", action: "read", id: (row) => row.id },
    { bypassForOrgAdmin: true },
  );
  const readableIds = new Set(readable.map((row) => row.id));
  const denied = collectionIds.filter((id) => !readableIds.has(id));
  if (denied.length > 0) {
    throw new ApiError(
      `You do not have access to these knowledge bases: ${denied.join(", ")}`,
      403,
      "RAG_COLLECTION_NOT_ACCESSIBLE",
    );
  }
}
