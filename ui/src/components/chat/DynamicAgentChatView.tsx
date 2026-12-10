"use client";

import { ChatPanel } from "@/components/chat/DynamicAgentChatPanel";
import { useAppAssistantPresentation, useAssistantComposerOptions } from "@/components/agentic-apps/AssistantComposerOptions";
import { DynamicAgentContext } from "@/components/dynamic-agents/DynamicAgentContext";
import { ResizableHandle,ResizablePanel,ResizablePanelGroup } from "@/components/ui/resizable";
import type { DynamicAgentConfig } from "@/types/dynamic-agent";
import { useCallback,useRef,useState,useSyncExternalStore } from "react";
import { usePanelRef } from "react-resizable-panels";
import { useChatCoordination } from "@/hooks/use-chat-coordination";
import { TeamRoomSheet } from "@/components/chat/team/TeamRoom";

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
  // The team room opens in the Workspace sidebar, next to the chat that started it.
  const [teamRoom, setTeamRoom] = useState<{ conversationId: string; turnId: string }>();
  const teamRoomTurn = teamRoom?.conversationId === conversationId ? teamRoom.turnId : undefined;
  const teamRoomOpener = useRef<HTMLElement | null>(null);
  const coordination = useChatCoordination(conversationId, selectedAgentId);
  const recipientId = coordination.selectedAgentId;
  const recipient = recipientId === selectedAgentId ? agent : coordination.availableAgents.find(candidate => candidate._id === recipientId);
  const { app, configuration } = useAppAssistantPresentation(agent?.presentation?.available ? agent.presentation.app.id : undefined, selectedAgentId);
  const options = app?.assistantOptions;
  const { requestOptions, composerHeader } = useAssistantComposerOptions(options, configuration, app?.appId);
  const assistantLabel = app ? app.assistantLabel?.trim() || "Ask CAIPE" : undefined;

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

  const openTeamRoom = useCallback((turnId: string, opener: HTMLElement) => {
    teamRoomOpener.current = opener;
    setTeamRoom({ conversationId, turnId });
    // Narrow screens show the room full screen; wider ones in the Workspace sidebar.
    if (!narrow && contextPanelCollapsed) handleCollapse(false);
  }, [conversationId, contextPanelCollapsed, handleCollapse, narrow]);
  const closeTeamRoom = useCallback((restoreFocus = true) => {
    setTeamRoom(undefined);
    // Wait for the sidebar to render without the room, then return to "Open room".
    if (restoreFocus) requestAnimationFrame(() => teamRoomOpener.current?.focus());
  }, []);

  const sheetActivity = narrow && teamRoomTurn && coordination.loadSlimActivity
    ? coordination.slimActivity?.find(entry => entry.turnId === teamRoomTurn) : undefined;

  const isDisabled = recipientId === selectedAgentId
    ? agentNotFound || agentUnavailable || agent?.enabled === false
    : !recipient?.enabled;

  return (
    <>
    <ResizablePanelGroup
      direction={narrow ? "vertical" : "horizontal"}
      className="flex-1 min-w-0 h-full"
      data-animating={isAnimating || undefined}
    >
      {/* Chat Panel */}
      <ResizablePanel minSize={40}>
        <div className="flex-1 min-w-0 flex flex-col overflow-hidden h-full">
          <ChatPanel
            conversationId={conversationId}
            readOnly={readOnly || isDisabled}
            readOnlyReason={readOnlyReason ?? (agentUnavailable ? 'agent_unavailable' : agentNotFound ? 'agent_deleted' : agent?.enabled === false ? 'agent_disabled' : undefined)}
            apiConversation={apiConversation}
            agentId={recipientId}
            agent={recipient}
            coordination={coordination}
            teamRoomTurn={teamRoomTurn}
            onOpenTeamRoom={openTeamRoom}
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
      <ResizableHandle className="bg-transparent hover:bg-primary/40 focus-visible:bg-primary/40" />
      {/* Workspace stays to the right of chat (below it on narrow screens). */}
      <ResizablePanel
        panelRef={contextPanelRef}
        defaultSize={narrow ? "240px" : "340px"}
        minSize={narrow ? "160px" : "280px"}
        maxSize={narrow ? "55%" : "45%"}
        collapsible
        collapsedSize="48px"
        groupResizeBehavior="preserve-pixel-size"
        // The imperative handle can still describe the previous layout here.
        // Match the configured 48px rail using the newly reported size.
        onResize={(size) => {
          const collapsed = Math.abs(size.inPixels - 48) < 0.5;
          setContextPanelCollapsed(collapsed);
          // A collapsed sidebar can't show the room, so don't report it as open.
          if (collapsed && !narrow) setTeamRoom(undefined);
        }}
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
          teamRoomTurn={narrow ? undefined : teamRoomTurn}
          onCloseTeamRoom={closeTeamRoom}
        />
      </ResizablePanel>
    </ResizablePanelGroup>
    {sheetActivity && coordination.loadSlimActivity && (
      <TeamRoomSheet key={sheetActivity.turnId} activity={sheetActivity} load={coordination.loadSlimActivity} onClose={() => closeTeamRoom()} />
    )}
    </>
  );
}
