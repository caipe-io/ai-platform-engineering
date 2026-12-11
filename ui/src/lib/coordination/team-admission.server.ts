import { createHash, randomUUID } from "node:crypto";

import { ApiError } from "@/lib/api-error";
import { getAuditBackend } from "@/lib/audit";
import { approvedDirectoryCid } from "@/lib/chat-agent-directory.server";
import type { AuthResult } from "@/lib/da-proxy";
import { checkConversationParticipants } from "@/lib/rbac/conversation-participants";
import { requireAgentUsePermission } from "@/lib/rbac/openfga-agent-authz";
import type { TeamIdentity } from "./team-identities.server";

export type TeamAdmissionRefusal =
  | "DENY_NOT_PERMITTED"
  | "DENY_NOT_PARTICIPANT"
  | "DENY_NOT_APPROVED"
  | "DENY_RECORD_CHANGED"
  | "DENY_NO_IDENTITY";

/** What the chat owner is told about a refused teammate. */
export const REFUSAL_MESSAGES: Record<TeamAdmissionRefusal, string> = {
  DENY_NOT_PERMITTED: "not permitted for you",
  DENY_NOT_PARTICIPANT: "not in this chat",
  DENY_NOT_APPROVED: "not available",
  DENY_RECORD_CHANGED: "its Directory record changed and needs approval",
  DENY_NO_IDENTITY: "its identity was not recognised",
};

export const TEAM_ADMISSION_UNAVAILABLE = "DENY_PDP_UNAVAILABLE";

type Candidate = { agent_id: string };

export interface TeamAdmissionInput<T extends Candidate> {
  auth: AuthResult & { subject: string };
  chatId: string;
  /** Identifies this turn in audit events. */
  turn: string;
  roster: readonly T[];
  approvedIds: ReadonlySet<string>;
  identities: ReadonlyMap<string, TeamIdentity>;
}

export interface TeamAdmission<T extends Candidate> {
  admitted: (T & { did: string })[];
  refused: (T & { reason: TeamAdmissionRefusal })[];
}

const SUBJECT_SALT = process.env.AUDIT_SUBJECT_SALT ?? "caipe-098-audit";

function logTeamAdmissionDecision(input: {
  subject: string; agentId: string; chatId: string; turn: string;
  reason: TeamAdmissionRefusal | "OK" | typeof TEAM_ADMISSION_UNAVAILABLE; did?: string;
}): void {
  // Decisions only: no request text, contributions or key material.
  getAuditBackend().write({
    audit_event_id: randomUUID(),
    type: "agent_team_admission",
    ts: new Date().toISOString(),
    tenant_id: process.env.TENANT_ID ?? "default",
    subject_hash: "sha256:" + createHash("sha256").update(`${SUBJECT_SALT}:${input.subject}`).digest("hex"),
    action: "admit",
    outcome: input.reason === "OK" ? "allow" : "deny",
    reason_code: input.reason,
    resource_ref: `agent:${input.agentId}`,
    resource_type: "agent",
    resource_id: input.agentId,
    context_id: input.chatId,
    correlation_id: input.turn,
    ...(input.did && { identity: input.did }),
    component: "caipe-ui",
    source: "bff",
  });
}

/**
 * Decides which joined teammates may take part in this team turn. A teammate
 * is admitted only when the owner may use it, it is a participant of the chat,
 * its Directory record is approved, and its bound identity was issued for that
 * same record. Throws a retryable 503 when authorization cannot be decided, so
 * an outage never admits anyone.
 */
export async function admitTeammates<T extends Candidate>(input: TeamAdmissionInput<T>): Promise<TeamAdmission<T>> {
  const { auth, chatId, turn, roster } = input;
  const agentIds = roster.map(peer => peer.agent_id);
  let useDenials: (Response | null)[];
  let participants: boolean[];
  try {
    [useDenials, participants] = await Promise.all([
      Promise.all(agentIds.map(agentId => requireAgentUsePermission({ ...auth, agentId }))),
      checkConversationParticipants(chatId, agentIds),
    ]);
    if (useDenials.some(denial => denial?.status === 503)) throw new Error("Agent use check unavailable");
  } catch (error) {
    console.error("[team-admission] authorization unavailable", { chatId, error });
    for (const agentId of agentIds) {
      logTeamAdmissionDecision({ subject: auth.subject, agentId, chatId, turn, reason: TEAM_ADMISSION_UNAVAILABLE });
    }
    throw new ApiError("Team access couldn't be checked right now. Try again in a moment.", 503, TEAM_ADMISSION_UNAVAILABLE);
  }

  const result: TeamAdmission<T> = { admitted: [], refused: [] };
  roster.forEach((peer, index) => {
    const identity = input.identities.get(peer.agent_id);
    const reason: TeamAdmissionRefusal | null =
      useDenials[index] ? "DENY_NOT_PERMITTED"
        : !participants[index] ? "DENY_NOT_PARTICIPANT"
          : !input.approvedIds.has(peer.agent_id) ? "DENY_NOT_APPROVED"
            : !identity ? "DENY_NO_IDENTITY"
              : identity.cid !== approvedDirectoryCid(peer.agent_id) ? "DENY_RECORD_CHANGED"
                : null;
    logTeamAdmissionDecision({ subject: auth.subject, agentId: peer.agent_id, chatId, turn, reason: reason ?? "OK", did: identity?.did });
    if (reason) result.refused.push({ ...peer, reason });
    else result.admitted.push({ ...peer, did: identity!.did });
  });
  return result;
}
