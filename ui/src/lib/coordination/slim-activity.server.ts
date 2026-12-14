import { createHash } from "node:crypto";
import { coordinationAdmissionId } from "@/lib/chat-coordination-admission";
import type {
  SlimTeamActivitySummary, SlimTeamContribution, SlimTeamLiveActivity, SlimTeamProgressEvent, SlimTeamRole, SlimTeamUnavailable,
} from "@/lib/chat-coordination";
import type { AuthResult } from "@/lib/da-proxy";
import { getCollection } from "@/lib/mongodb";
import { requireAgentUsePermission } from "@/lib/rbac/openfga-agent-authz";

export const SLIM_ACTIVITY_TURN_ID = /^[A-Za-z0-9._:-]{1,160}$/;

export interface SlimTeamActivityRecord extends SlimTeamActivitySummary {
  _id: string;
  conversationId: string;
  ownerSubject: string;
  createdAt: Date;
  contributions: (SlimTeamContribution & { agentId: string })[];
  events?: SlimTeamProgressEvent[];
  replies?: Partial<Record<SlimTeamRole, string>>;
  unavailable?: SlimTeamUnavailable[];
}

export interface SlimTeamProgress extends SlimTeamLiveActivity {
  turnId: string;
  expiresAt: Date;
  teammates: (SlimTeamLiveActivity["teammates"][number] & { agentId: string })[];
}

export interface SlimTeamAdmission {
  _id: string;
  generation: string;
  owner_subject?: string;
  slim_progress?: SlimTeamProgress;
}

export const slimTeamAdmissions = () => getCollection<SlimTeamAdmission>("chat_coordination_admissions");

const activity = () => getCollection<SlimTeamActivityRecord>("chat_slim_team_activity");

function activityId(conversationId: string, ownerSubject: string, turnId: string): string {
  return createHash("sha256").update(JSON.stringify([conversationId, ownerSubject, turnId])).digest("hex");
}

export async function saveSlimTeamActivity(record: Omit<SlimTeamActivityRecord, "_id">): Promise<void> {
  const _id = activityId(record.conversationId, record.ownerSubject, record.turnId);
  await (await activity()).updateOne({ _id }, { $setOnInsert: { ...record, _id } }, { upsert: true });
}

export async function listSlimTeamActivity(
  conversationId: string, auth: AuthResult & { subject: string }, primaryId: string | null | undefined,
): Promise<SlimTeamActivitySummary[]> {
  const ownerSubject = auth.subject;
  const [finished, admission] = await Promise.all([
    (await activity()).find({ conversationId, ownerSubject })
      .sort({ createdAt: -1 }).limit(100)
      .project<SlimTeamActivitySummary>({ _id: 0, turnId: 1, participantCount: 1, deliveries: 1 }).toArray(),
    primaryId && (await slimTeamAdmissions()).findOne({
      _id: { $in: [coordinationAdmissionId(conversationId, primaryId), conversationId] },
      owner_subject: ownerSubject, "slim_progress.expiresAt": { $gt: new Date() },
    }, { projection: { _id: 0, slim_progress: 1 } }),
  ]);
  const progress = admission && admission.slim_progress;
  if (!progress || finished.some(receipt => receipt.turnId === progress.turnId)) return finished;

  // One teammate's output can include material received from another teammate.
  const denials = progress.outputs && await Promise.all(progress.teammates.map(({ agentId }) =>
    requireAgentUsePermission({ ...auth, agentId })));
  return [{
    turnId: progress.turnId,
    participantCount: progress.teammates.length,
    deliveries: progress.events.filter(event => event.type === "handoff").length,
    live: {
      teammates: progress.teammates.map(({ role, handle, runtime }) => ({ role, handle, ...(runtime && { runtime }) })),
      events: progress.events,
      ...(progress.unavailable?.length && { unavailable: progress.unavailable }),
      ...(denials && !denials.some(Boolean) && {
        outputs: progress.outputs, ...(progress.replies && { replies: progress.replies }),
      }),
    },
  }, ...finished];
}

export async function getSlimTeamActivity(
  conversationId: string, ownerSubject: string, turnId: string,
): Promise<SlimTeamActivityRecord | null> {
  return (await activity()).findOne({ _id: activityId(conversationId, ownerSubject, turnId), conversationId, ownerSubject, turnId });
}
