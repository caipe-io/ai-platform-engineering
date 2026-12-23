"use client";

import { useCallback } from "react";

import { matchesAssistantConversation } from "@/lib/agentic-apps/assistant-conversations";
import { apiClient } from "@/lib/api-client";
import { getStorageMode } from "@/lib/storage-config";
import HostConversationActions from "@/native-extensions/HostConversationActions";
import { useChatStore } from "@/store/chat-store";
import { getAgentId, type Conversation } from "@/types/a2a";
import { AssistantHistory, type AssistantHistoryItem } from "@/components/chat/AssistantHistory";

/** Browsing never changes the sidebar filter or bypasses app/agent authorization. */
export function AppAssistantHistory({ appId, agentId, includeLegacy = false, selectedId, onSelect, onArchived, revision = 0, disabled = false }: {
  appId: string; agentId: string; includeLegacy?: boolean; selectedId?: string;
  onSelect: (id: string) => Promise<void>;
  onArchived: (id: string) => void;
  revision?: number; disabled?: boolean;
}): React.ReactElement {
  const load = useCallback(async (nextPage: number): Promise<{ items: AssistantHistoryItem[]; hasMore: boolean }> => {
    const matches = (agent: string | null | undefined, metadata?: Record<string, unknown>) =>
      matchesAssistantConversation(appId, agentId, agent, metadata, includeLegacy);
    if (getStorageMode() !== "mongodb") return { hasMore: false, items: useChatStore.getState().conversations
      .filter((item: Conversation) => (!item.accessLevel || item.accessLevel === "owner") && item.messages.length > 0 && matches(getAgentId(item), item.metadata))
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
      .map(item => ({ id: item.id, title: item.title, updatedAt: item.updatedAt.toISOString() })) };
    const response = await apiClient.getConversations({ page: nextPage, page_size: 20, source: "web", client_type: "webui", archived: false, non_empty: true });
    return { hasMore: response.has_more, items: response.items
      .filter(item => item.access_level === "owner" && matches(getAgentId(item), item.metadata))
      .map(item => ({ id: item._id, title: item.title, updatedAt: item.updated_at ? new Date(item.updated_at).toISOString() : undefined })) };
  }, [appId, agentId, includeLegacy]);

  return (
    <AssistantHistory title="Your app chats" listLabel="Your app chat history"
      load={load} selectedId={selectedId} onSelect={onSelect} revision={revision} disabled={disabled}
      renderActions={(item, refresh, busy) => (
        <HostConversationActions appId={appId} agentId={agentId} conversationId={item.id} conversationTitle={item.title} deferLoad disabled={busy}
            onHistoryChange={refresh} onArchived={() => { onArchived(item.id); refresh(); }} />
      )}
    />
  );
}
