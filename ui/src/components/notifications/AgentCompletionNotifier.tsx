"use client";

import {
  deliverAgentCompletionAlert,
  deliverAgentInputBrowserAlert,
  loadAgentCompletionPreferences,
  prepareBrowserNotificationDelivery,
  primeCompletionChime,
} from "@/lib/agent-completion-notifications";
import { useChatStore } from "@/store/chat-store";
import type { ChatMessage } from "@/types/a2a";
import { useEffect,useRef } from "react";

function chatAlertEvent(message: ChatMessage) {
  if (message.turnStatus === "waiting_for_input") return "input_required";
  if (message.error && message.turnStatus !== "cancelled") return "failed";
  if (message.turnStatus === "done" && message.isFinal !== false) return "completed";
  return undefined;
}

function latestAssistantMessage(messages: ChatMessage[]): ChatMessage | undefined {
  return [...messages].reverse().find((message) => message.role === "assistant");
}

/**
 * Observes the protocol-neutral chat store rather than any provider stream.
 * Dynamic Agents, AG-UI, and Harness Gateway runs all converge on this state.
 */
export function AgentCompletionNotifier(): null {
  const conversations = useChatStore((state) => state.conversations);
  const streamingConversations = useChatStore((state) => state.streamingConversations);
  const previousStreamingIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    let disposed = false;
    let removeUnlockListeners: (() => void) | undefined;

    void loadAgentCompletionPreferences().then((preferences) => {
      if (disposed) return;
      if (preferences.browserEnabled) void prepareBrowserNotificationDelivery();
      if (!preferences.chimeEnabled) return;
      const unlock = () => {
        void primeCompletionChime();
        removeUnlockListeners?.();
      };
      removeUnlockListeners = () => {
        window.removeEventListener("pointerdown",unlock);
        window.removeEventListener("keydown",unlock);
      };
      window.addEventListener("pointerdown",unlock,{ once: true });
      window.addEventListener("keydown",unlock,{ once: true });
    });

    return () => {
      disposed = true;
      removeUnlockListeners?.();
    };
  }, []);

  useEffect(() => {
    const currentStreamingIds = new Set(streamingConversations.keys());

    for (const conversationId of previousStreamingIdsRef.current) {
      if (currentStreamingIds.has(conversationId)) continue;
      const conversation = conversations.find((item) => item.id === conversationId);
      const message = conversation ? latestAssistantMessage(conversation.messages) : undefined;
      if (!conversation || !message) continue;
      const eventType = chatAlertEvent(message);
      // The endpoint checks ownership and the current opt-in before it queues anything.
      if (eventType && conversation.accessLevel !== "shared" &&
          conversation.accessLevel !== "shared_readonly" && conversation.accessLevel !== "admin_audit" &&
          conversation.source !== "autonomous") {
        void fetch("/api/notifications/agent-events", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            conversation_id: conversationId,
            event_id: `web:${message.id}:${eventType}`,
            event_type: eventType,
          }),
        }).then(async (response) => {
          if (eventType !== "input_required" || !response.ok) return;
          const result = await response.json();
          if (result.data?.browser_alert === true) {
            await deliverAgentInputBrowserAlert({ conversationId, messageId: message.id });
          }
        }).catch(() => undefined);
      }
      if (message.turnStatus !== "done" || message.isFinal === false) continue;

      void deliverAgentCompletionAlert({
        agentName: message.agentName,
        conversationId,
        messageId: message.id,
      });
    }

    previousStreamingIdsRef.current = currentStreamingIds;
  }, [conversations,streamingConversations]);

  return null;
}
