/**
 * Agent Team participation: `agent:<agentId> participant conversation:<chatId>`.
 *
 * Participation grants nothing by itself. Team admission checks it so a
 * teammate can only receive work in chats it was joined to.
 */
import {
  batchCheckOpenFgaTuples,
  writeOpenFgaTuples,
  type OpenFgaReconcileResult,
  type OpenFgaTupleKey,
} from "@/lib/rbac/openfga";

export const CONVERSATION_PARTICIPANT_RELATION = "participant";

const ID_PATTERN = /^[A-Za-z0-9._-]{1,200}$/;

function participantTuple(conversationId: string, agentId: string): OpenFgaTupleKey {
  if (!ID_PATTERN.test(conversationId) || !ID_PATTERN.test(agentId)) {
    throw new Error("Invalid conversation or agent id for a participant tuple");
  }
  return {
    user: `agent:${agentId}`,
    relation: CONVERSATION_PARTICIPANT_RELATION,
    object: `conversation:${conversationId}`,
  };
}

/** Builds participant tuples; exported for the backfill migration. */
export function conversationParticipantTuples(
  conversationId: string,
  agentIds: readonly string[],
): OpenFgaTupleKey[] {
  return agentIds.map(agentId => participantTuple(conversationId, agentId));
}

export async function writeConversationParticipant(
  conversationId: string,
  agentId: string,
): Promise<OpenFgaReconcileResult> {
  return writeOpenFgaTuples({ writes: [participantTuple(conversationId, agentId)], deletes: [] });
}

export async function deleteConversationParticipant(
  conversationId: string,
  agentId: string,
): Promise<OpenFgaReconcileResult> {
  return writeOpenFgaTuples({ writes: [], deletes: [participantTuple(conversationId, agentId)] });
}

/**
 * Returns which agents are participants, in input order. Throws when the
 * authorization service is unavailable so callers can fail closed.
 */
export async function checkConversationParticipants(
  conversationId: string,
  agentIds: readonly string[],
): Promise<boolean[]> {
  return batchCheckOpenFgaTuples(conversationParticipantTuples(conversationId, agentIds));
}
