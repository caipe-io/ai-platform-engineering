"use client";

import { ArchiveRestore, Link2, LocateFixed, Maximize2, Minimize2, Plus, Sparkles, X } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";

import { ArchiveConversationButton } from "@/components/chat/ArchiveConversationButton";
import { ASSISTANT_TITLE_REFRESH_DELAYS_MS, AssistantHistory } from "@/components/chat/AssistantHistory";
import { ChatPanel } from "@/components/chat/DynamicAgentChatPanel";
import { RecycleBinDialog } from "@/components/chat/RecycleBinDialog";
import { AgentAvatar } from "@/components/dynamic-agents/AgentAvatar";
import { GuardedNavigationLink } from "@/components/layout/GuardedNavigationLink";
import { usePlatformHelperSpotlight } from "@/components/platform/PlatformHelperSpotlight";
import { Button } from "@/components/ui/button";
import { CAIPESpinner } from "@/components/ui/caipe-spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipPortalContainerContext, TooltipTrigger } from "@/components/ui/tooltip";
import { apiClient } from "@/lib/api-client";
import { getConfig } from "@/lib/config";
import { helperChatIssuesForPage } from "@/lib/platform-helper-chat-issues";
import { helperPageContext } from "@/lib/platform-helper-page-context";
import { isPlatformHelperTargetId, PLATFORM_HELPER_TARGETS } from "@/lib/product-tour-catalog";
import { readHelperTabState, writeHelperTabState } from "@/lib/platform-helper-tab-state";
import { isToolStartData, type StreamEvent } from "@/lib/streaming/types";
import { cn } from "@/lib/utils";
import { nativeExtensionForHostPath } from "@/native-extensions/runtime";
import { createEphemeralChatStore, restorePlatformHelperConversation, useChatStore } from "@/store/chat-store";

const HELPER_AGENT_ID = "platform-helper";

function helperShowTarget(events: StreamEvent[]) {
  const calls = new Set<string>();
  for (const { type, toolData } of events) {
    if (type === "tool_start" && isToolStartData(toolData) && toolData.tool_name === "show_me") {
      calls.add(toolData.tool_call_id);
    }
    if (type !== "tool_end" || !toolData || !calls.delete(toolData.tool_call_id) ||
        !("result" in toolData) || !toolData.result || toolData.error) continue;
    try {
      const { target_id } = JSON.parse(toolData.result);
      if (isPlatformHelperTargetId(target_id)) return target_id;
    } catch {
      // Spotlight targets come from structured show_me results.
    }
  }
}

async function loadHistory(page: number, signal?: AbortSignal) {
  const response = await fetch(`/api/platform/helper/history?page=${page}`, { cache: "no-store", signal });
  if (!response.ok) throw new Error("Could not load helper history.");
  const result: {
    items: { _id: string; title: string; updated_at: string; title_pending?: boolean }[];
    has_more: boolean;
  } = await response.json();
  return {
    items: result.items.map(item => ({ id: item._id, title: item.title, updatedAt: item.updated_at, titlePending: item.title_pending })),
    hasMore: result.has_more,
  };
}

type PlatformHelperProps = {
  pathname: string;
  appContent?: RefObject<HTMLElement | null>;
  subject?: string;
};

export function PlatformHelper({ pathname, appContent, subject }: PlatformHelperProps) {
  // These routes provide their own assistant launcher.
  const hasOwnAssistant = /^\/(?:apps|native-extensions|agentic-app-routes)(?:\/|$)/.test(pathname) ||
    Boolean(nativeExtensionForHostPath(pathname));
  useEffect(() => {
    if (!hasOwnAssistant || !subject) return;
    const saved = readHelperTabState(subject);
    if (saved?.open) writeHelperTabState(subject, { ...saved, open: false, expanded: false });
  }, [hasOwnAssistant, subject]);
  if (hasOwnAssistant) return null;
  return <HelperDialog key={subject} pathname={pathname} appContent={appContent} subject={subject} />;
}

function HelperDialog({ pathname, appContent, subject }: PlatformHelperProps) {
  const appName = getConfig("appName");
  const helperName = `${appName} Helper`;
  const composerLabel = `Ask ${appName}`;
  const [hasOpened, setHasOpened] = useState(false);
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const resizeLabel = expanded ? "Collapse helper" : "Expand helper";
  const [view, setView] = useState("chat");
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const [historyRevision, setHistoryRevision] = useState(0);
  const [chatPanelKey, setChatPanelKey] = useState(0);
  const [chatStore] = useState(createEphemeralChatStore);
  const [tabStateReady, setTabStateReady] = useState(false);
  const [savedConversationId, setSavedConversationId] = useState<string>();
  const [pendingConversationId, setPendingConversationId] = useState<string>();
  const [restoreFailed, setRestoreFailed] = useState(false);
  const [tooltipContainer, setTooltipContainer] = useState<HTMLDialogElement | null>(null);
  const conversationId = chatStore((state) => state.activeConversationId) ?? undefined;
  const chatTitle = chatStore((state) => state.conversations.find(item => item.id === conversationId)?.title);
  const activeTitle = chatTitle && chatTitle.toLowerCase() !== "new conversation" ? chatTitle : "";
  const hasMessages = chatStore((state) => Boolean(state.conversations.find(item => item.id === conversationId)?.messages.length));
  const isStreaming = chatStore((state) => Boolean(conversationId && state.streamingConversations.has(conversationId)));
  const dialogId = useId();
  const titleId = dialogId + "-title";
  const conversationTitleId = dialogId + "-conversation-title";
  const anchor = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const launcherButton = useRef<HTMLButtonElement>(null);
  const expandButton = useRef<HTMLButtonElement>(null);
  const chatTab = useRef<HTMLButtonElement>(null);
  const historySelection = useRef<AbortController>(null);
  const tabRestore = useRef<AbortController>(null);
  const settledTitles = useRef(new Set<string>());
  const setDialog = useCallback((node: HTMLDialogElement | null) => {
    dialog.current = node;
    setTooltipContainer(node);
  }, []);

  useEffect(() => {
    if (!subject) return;
    const saved = readHelperTabState(subject);
    if (saved) {
      setHasOpened(saved.open);
      setOpen(saved.open);
      setExpanded(saved.expanded);
      setSavedConversationId(saved.conversationId);
      setPendingConversationId(saved.conversationId);
    }
    setTabStateReady(true);
  }, [subject]);

  useEffect(() => {
    if (subject && tabStateReady) {
      writeHelperTabState(subject, { open, expanded, conversationId: savedConversationId });
    }
  }, [expanded, open, savedConversationId, subject, tabStateReady]);

  useEffect(() => {
    if (!open || view !== "chat" || !pendingConversationId) return;
    const controller = new AbortController();
    tabRestore.current = controller;
    void restorePlatformHelperConversation(chatStore, pendingConversationId, controller.signal)
      .catch(() => {
        if (controller.signal.aborted) return;
        setSavedConversationId(undefined);
        setRestoreFailed(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setPendingConversationId(undefined);
      });
    return () => {
      controller.abort();
      if (tabRestore.current === controller) tabRestore.current = null;
    };
  }, [chatStore, open, pendingConversationId, view]);

  useEffect(() => {
    if (!open || view !== "chat" || !conversationId || !hasMessages ||
        isStreaming || settledTitles.current.has(conversationId)) return;
    const id = conversationId;
    const request = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    function refreshTitle() {
      const delay = ASSISTANT_TITLE_REFRESH_DELAYS_MS[attempt++];
      if (delay === undefined || request.signal.aborted) return;
      timer = setTimeout(async () => {
        try {
          const response = await fetch(`/api/platform/helper/history/${encodeURIComponent(id)}?view=title`, {
            cache: "no-store", signal: request.signal,
          });
          if (!response.ok || request.signal.aborted) return;
          const result = await response.json() as { title?: string; title_pending?: boolean };
          if (request.signal.aborted || typeof result.title !== "string") return;
          const title = result.title;
          chatStore.setState(state => ({
            conversations: state.conversations.map(item => item.id === id ? { ...item, title } : item),
          }));
          if (result.title_pending) refreshTitle();
          else settledTitles.current.add(id);
        } catch {
          // The current title remains visible if the title lookup is unavailable.
        }
      }, delay);
    }
    refreshTitle();
    return () => {
      request.abort();
      clearTimeout(timer);
    };
  }, [open, view, conversationId, hasMessages, isStreaming, chatStore]);

  const changeView = useCallback((nextView: string) => {
    if (nextView !== "history") historySelection.current?.abort();
    setView(nextView);
  }, []);

  const selectHistory = useCallback(async (id: string) => {
    const activeId = chatStore.getState().activeConversationId;
    if (id !== activeId) {
      const controller = new AbortController();
      historySelection.current?.abort();
      historySelection.current = controller;
      try {
        await restorePlatformHelperConversation(chatStore, id, controller.signal);
        if (controller.signal.aborted) return;
      } finally {
        if (historySelection.current === controller) historySelection.current = null;
      }
      setSavedConversationId(id);
      setPendingConversationId(undefined);
      setRestoreFailed(false);
      setChatPanelKey(key => key + 1);
    }
    changeView("chat");
    chatTab.current?.focus({ preventScroll: true });
  }, [changeView, chatStore]);

  const clearCurrentChat = () => {
    tabRestore.current?.abort();
    setPendingConversationId(undefined);
    setSavedConversationId(undefined);
    setRestoreFailed(false);
    chatStore.getState().setActiveConversation(null);
    setChatPanelKey(key => key + 1);
  };

  const startNewChat = () => {
    clearCurrentChat();
    changeView("chat");
    chatTab.current?.focus({ preventScroll: true });
  };

  const archiveChat = async (id: string, refresh: () => void) => {
    setArchiveError(null);
    setArchiving(true);
    try {
      await apiClient.deleteConversation(id, "platform-helper");
      if (chatStore.getState().activeConversationId === id) clearCurrentChat();
      else if (savedConversationId === id) setSavedConversationId(undefined);
      chatStore.setState(state => ({ conversations: state.conversations.filter(item => item.id !== id) }));
      refresh();
    } catch {
      setArchiveError("Could not archive this Helper chat. Try again.");
    } finally {
      setArchiving(false);
    }
  };

  const close = useCallback(() => {
    tabRestore.current?.abort();
    dialog.current?.close();
    setOpen(false);
    setExpanded(false);
    setArchiveOpen(false);
    changeView("chat");
    launcherButton.current?.focus({ preventScroll: true });
  }, [changeView]);
  const { showTarget, spotlight } = usePlatformHelperSpotlight({
    pathname,
    onReveal: () => setExpanded(false),
  });

  useLayoutEffect(() => {
    const panel = dialog.current;
    if (!open || !panel) return;
    const wasOpen = panel.open;
    if (wasOpen) panel.close();
    if (expanded) panel.showModal();
    else panel.show();

    const target = wasOpen ? expandButton.current : title.current;
    target?.focus({ preventScroll: true });
  }, [expanded, open]);

  useEffect(() => {
    if (!open || expanded) return;
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) close();
    };
    document.addEventListener("keydown", dismissOnEscape);
    return () => document.removeEventListener("keydown", dismissOnEscape);
  }, [close, expanded, open]);

  useEffect(() => () => {
    historySelection.current?.abort();
    const state = chatStore.getState();
    for (const id of state.streamingConversations.keys()) state.cancelConversationRequest(id);
  }, [chatStore]);

  useEffect(() => {
    const content = appContent?.current;
    const element = anchor.current;
    const launcher = launcherButton.current;
    if (!/^\/chat(?:\/|$)/.test(pathname) || !content || !element || !launcher || typeof ResizeObserver === "undefined") return;

    let composer: HTMLElement | null = null;
    const updateComposerInset = () => {
      const composerBounds = composer?.getBoundingClientRect();
      const launcherBounds = launcher.getBoundingClientRect();
      const overlaps = composerBounds && composerBounds.width > 0 &&
        launcherBounds.left < composerBounds.right && launcherBounds.right > composerBounds.left;
      const inset = overlaps ? Math.max(0, element.getBoundingClientRect().bottom - composerBounds.top) : 0;
      element.style.setProperty("--helper-composer-inset", `${inset}px`);
    };
    const resizeObserver = new ResizeObserver(updateComposerInset);
    resizeObserver.observe(content);
    resizeObserver.observe(launcher);

    const observeComposer = () => {
      if (composer && content.contains(composer)) return;
      if (composer) resizeObserver.unobserve(composer);
      composer = content.querySelector("[data-chat-composer]");
      if (composer) resizeObserver.observe(composer);
      updateComposerInset();
    };
    const mutationObserver = new MutationObserver(observeComposer);
    mutationObserver.observe(content, { childList: true, subtree: true });
    observeComposer();

    return () => {
      mutationObserver.disconnect();
      resizeObserver.disconnect();
      element.style.removeProperty("--helper-composer-inset");
    };
  }, [appContent, pathname]);

  useEffect(() => {
    const viewport = window.visualViewport;
    const element = anchor.current;
    if (!open || !viewport || !element) return;

    const updateKeyboardInset = () => {
      const inset = viewport.scale === 1 ? Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop) : 0;
      element.style.setProperty("--helper-keyboard-inset", `${inset}px`);
    };
    updateKeyboardInset();
    viewport.addEventListener("resize", updateKeyboardInset);
    viewport.addEventListener("scroll", updateKeyboardInset);
    return () => {
      viewport.removeEventListener("resize", updateKeyboardInset);
      viewport.removeEventListener("scroll", updateKeyboardInset);
      element.style.removeProperty("--helper-keyboard-inset");
    };
  }, [open]);

  const clientContext = useCallback(() => {
    const page = helperPageContext(pathname, window.location.search);
    const issues = window.location.pathname === pathname ? helperChatIssuesForPage(pathname, useChatStore.getState()) : [];
    return { ...page, ...(issues.length > 0 && { chat_issues: issues }) };
  }, [pathname]);

  return (
    <div ref={anchor} className="pointer-events-none relative z-[65] shrink-0 [--helper-inset:max(var(--helper-composer-inset,0px),var(--helper-keyboard-inset,0px))]">
      <div className="pointer-events-auto absolute right-[max(.75rem,env(safe-area-inset-right))] bottom-[calc(max(.75rem,env(safe-area-inset-bottom))+var(--helper-inset))]">
        <Tooltip className="flex">
          <TooltipTrigger asChild>
            <Button
              ref={launcherButton}
              type="button"
              size="icon"
              variant="ghost"
              className="size-11 rounded-xl shadow-lg shadow-primary/15 hover:brightness-110 [&_svg]:size-6"
              aria-label={helperName}
              aria-haspopup="dialog"
              aria-expanded={open}
              aria-controls={open ? dialogId : undefined}
              onClick={() => {
                if (open) close();
                else {
                  setHasOpened(true);
                  setOpen(true);
                }
              }}
            >
              <AgentAvatar as="span" size="size-11" icon={Sparkles} useGlobalTheme />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="left" className="pointer-events-none">{helperName}</TooltipContent>
        </Tooltip>

        {hasOpened && (
          <dialog
            ref={setDialog}
            id={dialogId}
            aria-labelledby={titleId}
            aria-describedby={activeTitle ? conversationTitleId : undefined}
            aria-modal={expanded || undefined}
            onCancel={(event) => {
              // File input cancellation bubbles to the dialog.
              if (event.target !== event.currentTarget) return;
              event.preventDefault();
              close();
            }}
            className={cn(
              "inset-auto max-h-none max-w-none flex-col overflow-hidden rounded-2xl border border-primary/20 bg-card text-card-foreground shadow-2xl shadow-black/25 open:flex",
              expanded
                ? "fixed inset-x-0 top-0 bottom-[var(--helper-keyboard-inset,0px)] m-auto h-[calc(100dvh-var(--helper-keyboard-inset,0px))] w-full max-sm:rounded-none sm:h-[calc(75dvh-var(--helper-keyboard-inset,0px))] sm:w-[75vw] backdrop:bg-black/45"
                : "absolute right-0 bottom-full mb-2.5 h-[min(33rem,calc(100dvh-var(--helper-inset)-8rem-env(safe-area-inset-bottom)))] w-[min(35rem,calc(100vw-1.5rem))]",
            )}
          >
            <TooltipPortalContainerContext.Provider value={tooltipContainer}>
              <header className="flex shrink-0 items-center justify-between gap-2 border-b bg-linear-to-br from-primary/15 via-primary/5 to-card px-3 py-2 sm:px-4">
                <div className="flex min-w-0 items-center gap-2.5">
                  <AgentAvatar as="span" size="size-8" rounded="rounded-lg" icon={Sparkles} useGlobalTheme />
                  <h2 ref={title} tabIndex={-1} className="truncate text-sm font-semibold outline-none focus-visible:ring-0 focus-visible:ring-offset-0" title={activeTitle ? `${helperName} · ${activeTitle}` : helperName}>
                    <span id={titleId}>{helperName}</span>
                    {activeTitle && <><span aria-hidden> · </span><span id={conversationTitleId}>{activeTitle}</span></>}
                  </h2>
                </div>
                <nav aria-label="Helper controls" className="flex shrink-0 items-center gap-1">
                  <Tooltip>
                    <TooltipTrigger>
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        className="size-9 rounded-xl text-muted-foreground"
                        aria-label="New chat"
                        disabled={isStreaming}
                        onClick={startNewChat}
                      >
                        <Plus aria-hidden />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent side="bottom" className="pointer-events-none">New chat</TooltipContent>
                  </Tooltip>
                  <Tooltip>
                    <TooltipTrigger>
                      <Button asChild variant="ghost" size="icon" className="size-9 rounded-xl text-muted-foreground">
                        <GuardedNavigationLink href="/settings/connect" onClick={() => close()}>
                          <Link2 aria-hidden />
                          <span className="sr-only">Connect a client such as Codex, Claude Code, or OpenCode to manage {appName}</span>
                        </GuardedNavigationLink>
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent side="bottom" className="pointer-events-none w-40 whitespace-normal leading-relaxed">Connect Codex, Claude Code, or OpenCode to manage {appName}.</TooltipContent>
                  </Tooltip>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        ref={expandButton}
                        type="button"
                        size="icon"
                        variant="ghost"
                        className="size-10 rounded-xl text-muted-foreground"
                        aria-label={resizeLabel}
                        onClick={() => {
                          if (expanded) changeView("chat");
                          setExpanded(!expanded);
                        }}
                      >
                        {expanded ? <Minimize2 aria-hidden /> : <Maximize2 aria-hidden />}
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent side="bottom" className="pointer-events-none">{resizeLabel}</TooltipContent>
                  </Tooltip>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        className="size-10 rounded-xl text-muted-foreground"
                        aria-label="Close helper"
                        onClick={close}
                      >
                        <X aria-hidden />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent side="bottom" className="pointer-events-none">Close helper</TooltipContent>
                  </Tooltip>
                </nav>
              </header>
              <Tabs value={view} onValueChange={changeView} activationMode="manual" className="flex min-h-0 flex-1 flex-col">
                {expanded && (
                  <div className="flex min-w-0 shrink-0 items-center border-b px-3 sm:px-4">
                    <TabsList aria-label={helperName} indicator="underline" className="h-11 justify-start gap-3 rounded-none bg-transparent p-0">
                      <TabsTrigger ref={chatTab} value="chat" className="h-full rounded-none px-1">Chat</TabsTrigger>
                      <TabsTrigger value="history" className="h-full rounded-none px-1">History</TabsTrigger>
                    </TabsList>
                  </div>
                )}
                {expanded && (
                  <TabsContent value="history" className="m-0 flex min-h-0 flex-1 flex-col">
                    {archiveError && <p role="alert" className="px-4 pt-2 text-sm text-destructive">{archiveError}</p>}
                    <AssistantHistory
                      title="Your helper chats"
                      listLabel="Your helper chat history"
                      load={loadHistory}
                      onSelect={selectHistory}
                      selectedId={conversationId}
                      disabled={isStreaming || archiving}
                      revision={historyRevision * 2 + (isStreaming ? 1 : 0)}
                      renderActions={(item, refresh, busy) => (
                        <ArchiveConversationButton disabled={busy} onClick={() => void archiveChat(item.id, refresh)} />
                      )}
                      headerActions={(
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button type="button" variant="ghost" size="icon" aria-label="Open chat archive"
                              onClick={() => setArchiveOpen(true)}>
                              <ArchiveRestore aria-hidden />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent className="pointer-events-none">Open chat archive</TooltipContent>
                        </Tooltip>
                      )}
                    />
                  </TabsContent>
                )}
                <TabsContent
                  value="chat"
                  forceMount
                  hidden={view !== "chat"}
                  {...(!expanded && { role: "group", "aria-labelledby": titleId, tabIndex: -1 })}
                  className="m-0 min-h-0 flex-1"
                >
                  {pendingConversationId ? (
                    <div className="py-8">
                      <p role="status" className="sr-only">Loading your Helper chat…</p>
                      <div aria-hidden="true">
                        <CAIPESpinner size="md" />
                      </div>
                    </div>
                  ) : <>
                    {restoreFailed && <p role="status" className="px-4 py-2 text-sm text-muted-foreground">
                      Couldn’t reopen your last Helper chat. Open History to find it.
                    </p>}
                    <ChatPanel
                      key={chatPanelKey}
                      agentId={HELPER_AGENT_ID}
                      agentDisplayName={helperName}
                      conversationId={conversationId}
                      chatStore={chatStore}
                      runtime="platform-helper"
                      onHelperConversationSaved={setSavedConversationId}
                      clientContext={clientContext}
                      placeholder={`${composerLabel}…`}
                      composerLabel={composerLabel}
                      emptyStateTitle="Let's get agent-ing"
                      emptyStateDescription={`Ask how to use ${appName}, find a resource, or draft a change for your review.`}
                      showAgentHeader={false}
                      showAuditNotice={false}
                      renderAssistantFooter={(events) => {
                        const target = helperShowTarget(events);
                        if (!target) return null;
                        return (
                          <Button type="button" size="sm" variant="outline" className="mr-2 mt-2 rounded-lg"
                            aria-label={`Show me ${PLATFORM_HELPER_TARGETS[target].label}`} onClick={() => showTarget(target)}>
                            <LocateFixed aria-hidden="true" />
                            Show me
                          </Button>
                        );
                      }}
                    />
                  </>}
                </TabsContent>
              </Tabs>
              <RecycleBinDialog open={archiveOpen} onOpenChange={setArchiveOpen} portalContainer={tooltipContainer}
                onRestored={() => setHistoryRevision(value => value + 1)} />
            </TooltipPortalContainerContext.Provider>
          </dialog>
        )}
      </div>
      {spotlight}
    </div>
  );
}
