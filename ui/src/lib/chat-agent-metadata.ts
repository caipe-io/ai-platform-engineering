import type { DynamicAgentConfig } from "@/types/dynamic-agent";

interface AgentInfoResult {
  agent: DynamicAgentConfig | null;
  notFound: boolean;
  unavailable?: boolean;
}

export function buildAgentChatTitle(agentName: string | undefined, appName: string, conversationTitle?: string): string {
  const title = conversationTitle?.trim();
  const chatName = title === "New Conversation" || title === agentName ? undefined : title;
  return [chatName, agentName, "Chat", appName].filter(Boolean).join(" · ");
}

/**
 * Resolve viewer-facing agent metadata without requiring manage/read access.
 *
 * The detail route is the richest source, but users who only have `agent#use`
 * can still chat with an agent and may not be allowed to read that route. The
 * available-agents route is already filtered by `agent#use`, so it is the
 * correct fallback for the chat identity header.
 */
export async function fetchAgentInfoForChat(agentId: string): Promise<AgentInfoResult> {
  try {
    const response = await fetch(`/api/dynamic-agents/agents/${encodeURIComponent(agentId)}`);
    if (response.ok) {
      const data = await response.json();
      return { agent: data.data as DynamicAgentConfig, notFound: false };
    }
  } catch (error) {
    console.error("[ChatContainer] Failed to fetch agent detail:", error);
  }

  try {
    const response = await fetch("/api/dynamic-agents/available");
    if (response.ok) {
      const data = await response.json();
      const agents = data.success && Array.isArray(data.data)
        ? data.data as DynamicAgentConfig[]
        : [];
      const agent = agents.find((candidate) => candidate._id === agentId) ?? null;
      if (agent) return { agent, notFound: false };
    }
  } catch (error) {
    console.error("[ChatContainer] Failed to fetch available agent metadata:", error);
  }

  // Detail 404s deliberately hide agents the caller cannot read. An empty
  // use-authorized list cannot prove deletion either, especially for a shared viewer.
  return { agent: null, notFound: false, unavailable: true };
}
