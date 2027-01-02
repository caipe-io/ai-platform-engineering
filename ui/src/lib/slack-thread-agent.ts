import { getAgentId } from "@/types/a2a";
import type { Conversation } from "@/types/mongodb";

export function slackThreadAgent(conversation: Pick<Conversation, "metadata" | "participants">): string | null {
  const owner = conversation.metadata?.thread_owner_agent_id;
  return typeof owner === "string" && owner.trim()
    ? owner.trim()
    : getAgentId(conversation) ?? null;
}
