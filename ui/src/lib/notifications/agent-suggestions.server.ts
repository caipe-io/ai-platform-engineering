import { NOTIFICATION_ENVELOPE_VERSION } from "@/lib/notifications/envelope";
import { publishNotificationRequest } from "@/lib/notifications/fanout.server";
import { agentSuggestionsHref } from "@/types/agent-suggestion";

export async function notifyAgentSuggestion({
  ownerSubject,
  agentId,
  suggestionId,
}: {
  ownerSubject: string;
  agentId: string;
  suggestionId: string;
}): Promise<void> {
  const { results, skipped } = await publishNotificationRequest({
    recipients: [{ subject: ownerSubject }],
    includeOrgAdmins: false,
    base: {
      id: suggestionId,
      version: NOTIFICATION_ENVELOPE_VERSION,
      type: "agent.suggestion_ready",
      occurred_at: new Date().toISOString(),
      resource: { type: "agent_suggestion", id: suggestionId },
      attempt_id: suggestionId,
      data: {
        status: "pending",
        title: "Agent prompt suggestion ready",
        summary: "Review a prompt suggestion for an agent you own.",
        callbackUri: agentSuggestionsHref(agentId, suggestionId),
      },
    },
  });
  if (results.failed || results.invalid || skipped) throw new Error("Could not deliver the suggestion notification");
}
