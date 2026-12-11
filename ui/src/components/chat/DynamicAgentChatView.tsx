"use client";

import { ChatPanel } from "@/components/chat/DynamicAgentChatPanel";
import { useAppAssistantPresentation, useAssistantComposerOptions } from "@/components/agentic-apps/AssistantComposerOptions";
import { DynamicAgentContext } from "@/components/dynamic-agents/DynamicAgentContext";
import { ResizableHandle,ResizablePanel,ResizablePanelGroup } from "@/components/ui/resizable";
import type { DynamicAgentConfig } from "@/types/dynamic-agent";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { usePanelRef } from "react-resizable-panels";
import { useChatCoordination } from "@/hooks/use-chat-coordination";
import { TeamRoom } from "@/components/chat/team-room/TeamRoom";
import { Users } from "lucide-react";

interface ChatViewProps {
  /** MongoDB conversation UUID */
  conversationId: string;
  /** The selected dynamic agent ID */
  selectedAgentId: string;
  /** Full agent config (null while loading) */
  agent?: DynamicAgentConfig | null;
  /** Whether the agent has been deleted */
  agentNotFound?: boolean;
  /** Metadata may be hidden from a shared viewer; this does not prove deletion. */
  agentUnavailable?: boolean;
  /** Whether the chat is read-only */
  readOnly?: boolean;
  /** Reason for read-only mode */
  readOnlyReason?: "admin_audit" | "shared_readonly";
  /** Whether this conversation is also used by an API client. */
  apiConversation?: boolean;
  /** Whether messages are still loading (show skeleton) */
  isLoadingMessages?: boolean;
}

const narrowQuery = "(max-width: 767px)";
function subscribeToViewport(onChange: () => void): () => void {
  const query = window.matchMedia(narrowQuery);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}
const isNarrowViewport = () => window.matchMedia(narrowQuery).matches;
const serverViewport = () => false;

/**
 * Chat view for Dynamic Agents.
 * Combines ChatPanel with a resizable DynamicAgentContext panel.
 */
export function ChatView({
  conversationId,
  selectedAgentId,
  agent,
  agentNotFound,
  agentUnavailable,
  readOnly,
  readOnlyReason,
  apiConversation,
  isLoadingMessages,
}: ChatViewProps) {
  const [contextPanelCollapsed, setContextPanelCollapsed] = useState(false);
  const narrow = useSyncExternalStore(subscribeToViewport, isNarrowViewport, serverViewport);
  const [isAnimating, setIsAnimating] = useState(false);
  const contextPanelRef = usePanelRef();
  const coordination = useChatCoordination(conversationId, selectedAgentId);
  const recipientId = coordination.selectedAgentId;
  const recipient = recipientId === selectedAgentId ? agent : coordination.availableAgents.find(candidate => candidate._id === recipientId);
  const { app, configuration } = useAppAssistantPresentation(agent?.presentation?.available ? agent.presentation.app.id : undefined, selectedAgentId);
  const options = app?.assistantOptions;
  const { requestOptions, composerHeader } = useAssistantComposerOptions(options, configuration, app?.appId);
  const assistantLabel = app ? app.assistantLabel?.trim() || "Ask CAIPE" : undefined;
  // The Team Room opens for a live @team turn unless the owner closed it in this chat.
  const [room, setRoom] = useState({ conversationId, open: false, closed: false });
  const roomState = room.conversationId === conversationId ? room : { conversationId, open: false, closed: false };
  const roomAvailable = Boolean(coordination.slimTeamAvailable && coordination.canManage && !readOnly);
  const liveTeamTurn = Boolean(coordination.slimActivity?.[0]?.live);
  // Keep an auto-opened room after the turn finishes so its replay stays in view.
  if (roomAvailable && liveTeamTurn && !roomState.open && !roomState.closed) {
    setRoom({ conversationId, open: true, closed: false });
  }
  const roomOpen = roomAvailable && (roomState.open || (liveTeamTurn && !roomState.closed));

  const handleCollapse = useCallback((collapsed: boolean) => {
    // Enable transition for programmatic expand/collapse, disable after animation
    setIsAnimating(true);
    if (collapsed) {
      contextPanelRef.current?.collapse();
    } else {
      contextPanelRef.current?.expand();
    }
    // Remove transition after animation completes so dragging isn't laggy
    setTimeout(() => setIsAnimating(false), 300);
  }, [contextPanelRef]);

  // Chat and room share the width; the Workspace folds to its rail meanwhile.
  useEffect(() => {
    if (roomOpen && !narrow) contextPanelRef.current?.collapse();
  }, [roomOpen, narrow, contextPanelRef]);

  const isDisabled = recipientId === selectedAgentId
    ? agentNotFound || agentUnavailable || agent?.enabled === false
    : !recipient?.enabled;

  return (
    <ResizablePanelGroup
      direction={narrow ? "vertical" : "horizontal"}
      className="flex-1 min-w-0 h-full"
      data-animating={isAnimating || undefined}
    >
      {/* Chat Panel */}
      <ResizablePanel id="chat" minSize={narrow ? "30%" : "360px"}>
        <div className="flex-1 min-w-0 flex flex-col overflow-hidden h-full">
          {roomAvailable && !roomOpen && (
            <div className="flex justify-end border-b px-3 py-1">
              <button
                type="button"
                onClick={() => setRoom({ conversationId, open: true, closed: false })}
                className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Users className="h-3.5 w-3.5" aria-hidden="true" />
                Open team room
              </button>
            </div>
          )}
          <ChatPanel
            conversationId={conversationId}
            readOnly={readOnly || isDisabled}
            readOnlyReason={readOnlyReason ?? (agentUnavailable ? 'agent_unavailable' : agentNotFound ? 'agent_deleted' : agent?.enabled === false ? 'agent_disabled' : undefined)}
            apiConversation={apiConversation}
            agentId={recipientId}
            agent={recipient}
            coordination={coordination}
            isLoadingMessages={isLoadingMessages}
            requestOptions={app ? requestOptions : undefined}
            composerHeader={composerHeader}
            placeholder={options?.presentation?.placeholder ?? (assistantLabel ? `${assistantLabel}…` : undefined)}
            emptyStateTitle={assistantLabel}
            showAuditNotice={options?.presentation?.showAuditNotice}
            feedbackPrompt={options?.presentation?.feedbackPrompt}
          />
        </div>
      </ResizablePanel>
      {roomOpen && (
        <>
          <ResizableHandle className="bg-border hover:bg-primary/40 focus-visible:bg-primary/40" />
          <ResizablePanel id="team-room" defaultSize={narrow ? "45%" : "40%"} minSize={narrow ? "180px" : "300px"}>
            <TeamRoom coordination={coordination} onClose={() => setRoom({ conversationId, open: false, closed: true })} />
          </ResizablePanel>
        </>
      )}
      <ResizableHandle className="bg-transparent hover:bg-primary/40 focus-visible:bg-primary/40" />
      {/* Workspace stays to the right of chat (below it on narrow screens). */}
      <ResizablePanel
        id="context"
        panelRef={contextPanelRef}
        defaultSize={narrow ? "240px" : "340px"}
        minSize={narrow ? "160px" : "280px"}
        maxSize={narrow ? "55%" : "45%"}
        collapsible
        collapsedSize="48px"
        groupResizeBehavior="preserve-pixel-size"
        // The imperative handle can still describe the previous layout here.
        // Match the configured 48px rail using the newly reported size.
        onResize={(size) => setContextPanelCollapsed(Math.abs(size.inPixels - 48) < 0.5)}
      >
        <DynamicAgentContext
          key={`${selectedAgentId}:${conversationId}`}
          conversationId={conversationId}
          agentId={selectedAgentId}
          agent={agent}
          agentNotFound={agentNotFound}
          collapsed={contextPanelCollapsed}
          onCollapse={handleCollapse}
          readOnly={readOnly || isDisabled}
          coordination={coordination}
        />
      </ResizablePanel>
    </ResizablePanelGroup>
  );
}
