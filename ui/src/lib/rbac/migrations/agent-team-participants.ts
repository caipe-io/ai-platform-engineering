import { getCollection } from "@/lib/mongodb";
import { conversationParticipantTuples } from "@/lib/rbac/conversation-participants";
import { writeOpenFgaTuples, type OpenFgaTupleKey } from "@/lib/rbac/openfga";

import type { MigrationApplyResult, MigrationPlanResult } from "./types";

/**
 * Writes `agent participant conversation` for every teammate already joined to
 * a live chat. Team admission refuses teammates without this tuple, so run it
 * before enabling identity-enforced team turns. Idempotent: existing tuples
 * are skipped by the writer.
 */
export const AGENT_TEAM_PARTICIPANTS_MIGRATION_ID = "agent_team_participants_v1";
export const AGENT_TEAM_PARTICIPANTS_CONFIRMATION = "MIGRATE conversation_participants TO v2";

const RELEASE = "0.6.0";
const ACTIVE_TEAM_FILTER = { deleted_at: null, "coordination_agents.0": { $exists: true } };

interface TeamConversationDoc {
  _id: string;
  coordination_agents?: Array<{ agent_id?: unknown }>;
}

export interface AgentTeamParticipantsPlan extends MigrationPlanResult {
  tuples: OpenFgaTupleKey[];
}

export function deriveAgentTeamParticipantsPlan(docs: TeamConversationDoc[]): AgentTeamParticipantsPlan {
  const tuples: OpenFgaTupleKey[] = [];
  const warnings: string[] = [];
  for (const doc of docs) {
    const agentIds = (doc.coordination_agents ?? [])
      .map(entry => entry.agent_id)
      .filter((id): id is string => typeof id === "string");
    try {
      tuples.push(...conversationParticipantTuples(String(doc._id), agentIds));
    } catch {
      // Ids outside the tuple grammar cannot be admitted anyway; report, don't abort.
      warnings.push(`Skipped conversation ${String(doc._id)}: an id is not a valid OpenFGA object id.`);
    }
  }
  return {
    migration_id: AGENT_TEAM_PARTICIPANTS_MIGRATION_ID,
    release: RELEASE,
    schema_area: "conversation_participants",
    kind: "explicit",
    from_version: 1,
    to_version: 2,
    counts: { team_conversations: docs.length, tuple_writes_planned: tuples.length },
    warnings,
    sample_diffs: tuples.slice(0, 5).map((tuple, index) => ({
      collection: "openfga_tuples",
      id: `${AGENT_TEAM_PARTICIPANTS_MIGRATION_ID}:write:${index}`,
      before: {},
      after: { ...tuple },
    })),
    tuple_writes_planned: tuples.length,
    confirmation: AGENT_TEAM_PARTICIPANTS_CONFIRMATION,
    tuples,
  };
}

export async function planAgentTeamParticipantsMigration(): Promise<AgentTeamParticipantsPlan> {
  const conversations = await getCollection<TeamConversationDoc>("conversations");
  const docs = await conversations
    .find(ACTIVE_TEAM_FILTER, { projection: { _id: 1, coordination_agents: 1 } })
    .toArray();
  return deriveAgentTeamParticipantsPlan(docs);
}

export async function applyAgentTeamParticipantsMigration(input: {
  plan: AgentTeamParticipantsPlan;
  actor: string;
  now: string;
}): Promise<MigrationApplyResult> {
  const { tuples, ...plan } = input.plan;
  const result = await writeOpenFgaTuples({ writes: tuples, deletes: [] });
  if (!result.enabled) throw new Error("OpenFGA is not configured; participant tuples were not written.");
  return {
    ...plan,
    applied_counts: { tuple_writes_applied: result.writes },
    applied_at: input.now,
    applied_by: input.actor,
  };
}
