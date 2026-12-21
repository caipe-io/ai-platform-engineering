export const DISLIKE_REASONS = ["Inaccurate", "Poorly Formatted", "Incomplete", "Off-topic", "Other"];
export const AGENT_SUGGESTIONS_PATH = "/dynamic-agents/suggestions";
export const AGENT_SUGGESTIONS_API = "/api/dynamic-agents/suggestions";
export const AGENT_SUGGESTION_INSTRUCTION_MAX_LENGTH = 1_000;

export interface AgentSuggestion {
  id: string;
  agentId: string;
  agentName: string;
  source?: "slack" | "web" | "webex";
  channelId?: string;
  createdAt: string;
  correction: string;
  instruction: string;
  channelInstructions: string;
  revision: string;
  status: "pending" | "applied" | "dismissed" | "proposed";
  globalAvailable: boolean;
  changeId?: string;
}

export type AgentSuggestionAction = "dismiss" | "apply_channel" | "propose_global";

export function agentSuggestionsHref(agentId: string, id?: string): string {
  const params = new URLSearchParams({ agentId });
  if (id) params.set("id", id);
  return `${AGENT_SUGGESTIONS_PATH}?${params}`;
}
