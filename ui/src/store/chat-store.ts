import { getErrorMessage } from "@/lib/error-utils";
import { create, type StateCreator } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import { Conversation, ChatMessage, MessageFeedback, TurnStatus, getAgentId, buildParticipants } from "@/types/a2a";
import { StreamEvent,type ContextUsageEventData } from "@/lib/streaming/types";
import { generateId } from "@/lib/utils";
import type { StreamAdapter } from "@/lib/streaming";
import { parseSSEStream } from "@/lib/streaming/parse-sse";
import { apiClient, type ConversationListFilter } from "@/lib/api-client";
import { getStorageMode, shouldUseLocalStorage } from "@/lib/storage-config";
import type { Artifact, Message as StoredMessage, StoredStreamEvent } from "@/types/mongodb";
import { MAX_INLINE_PERSIST_BYTES } from "@/lib/file-attachments";
import { debugLog, isDebugLoggingEnabled } from "@/lib/debug-log";

const DEFAULT_CONVERSATION_TITLE = "New Conversation";
const MAX_TITLE_INPUT = 2000;

const LAST_ACTIVE_CONVERSATION_KEY = "caipe-chat-last-active-conversation";

export function getLastActiveConversationId(): string | null {
  if (typeof window === "undefined") return null;
  return window.localStorage.getItem(LAST_ACTIVE_CONVERSATION_KEY);
}

/** Best-effort chat URL: resume last active conversation when possible. */
export function resolveChatNavigationPath(state: {
  conversations: Conversation[];
  activeConversationId: string | null;
}): string {
  const { conversations, activeConversationId } = state;
  const lastActive = activeConversationId ?? getLastActiveConversationId();
  if (lastActive) {
    if (
      conversations.length === 0 ||
      conversations.some((conversation) => conversation.id === lastActive)
    ) {
      return `/chat/${lastActive}`;
    }
  }
  if (conversations.length > 0) {
    const latest = [...conversations].sort(
      (a, b) => b.updatedAt.getTime() - a.updatedAt.getTime(),
    )[0];
    return `/chat/${latest.id}`;
  }
  return "/chat";
}

function persistLastActiveConversationId(id: string | null): void {
  if (typeof window === "undefined") return;
  if (id) {
    window.localStorage.setItem(LAST_ACTIVE_CONVERSATION_KEY, id);
  } else {
    window.localStorage.removeItem(LAST_ACTIVE_CONVERSATION_KEY);
  }
}

/**
 * True when the server says the conversation does not exist — expected for
 * conversations that only ever lived in local state. Any other failure (403 on
 * a conversation shared with the viewer, 5xx, network) means the row survives
 * on the server and a local-only removal would silently come back.
 */
function isConversationMissingError(error: unknown): boolean {
  // APIClientError carries the HTTP status; fall back to the message for
  // errors raised outside the API client.
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number") return status === 404;
  const message = getErrorMessage(error, "");
  return message.includes("404") || message.includes("not found");
}

function stringArraysEqual(left?: string[], right?: string[]): boolean {
  const normalizedLeft = left ?? [];
  const normalizedRight = right ?? [];
  return (
    normalizedLeft.length === normalizedRight.length &&
    normalizedLeft.every((value, index) => value === normalizedRight[index])
  );
}

function recordsEqual(
  left?: Record<string, "view" | "comment">,
  right?: Record<string, "view" | "comment">,
): boolean {
  const leftEntries = Object.entries(left ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const rightEntries = Object.entries(right ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return (
    leftEntries.length === rightEntries.length &&
    leftEntries.every(
      ([key, value], index) =>
        key === rightEntries[index]?.[0] && value === rightEntries[index]?.[1],
    )
  );
}

function sharingEqual(
  left: Conversation['sharing'],
  right: Conversation['sharing'],
): boolean {
  return (
    left?.is_public === right?.is_public &&
    left?.public_permission === right?.public_permission &&
    left?.share_link_enabled === right?.share_link_enabled &&
    stringArraysEqual(left?.shared_with, right?.shared_with) &&
    stringArraysEqual(left?.shared_with_teams, right?.shared_with_teams) &&
    recordsEqual(left?.team_permissions, right?.team_permissions)
  );
}

// Track streaming state per conversation
interface StreamingState {
  conversationId: string;
  messageId: string;
  /** Abortable handle for the active stream (wraps the stream adapter's abort). */
  client: { abort: () => void };
  // For Dynamic Agents: adapter reference for backend cancellation
  streamAdapter?: StreamAdapter;
  /** The user turn is saving and the stream can still be cancelled locally. */
  awaitingAdmission?: boolean;
  /** An uncertain Stop outlived the stream. Only a named retry may release it. */
  disconnected?: boolean;
  /** View-only subscriptions must never send execution controls. */
  readOnly?: boolean;
  /** Keep the subscription and execution fence until the server confirms stop. */
  stopping?: boolean;
  stopError?: string;
  /** Run this turn was admitted as, once the server has named it. */
  runId?: string | null;
}

interface SaveMessagesOptions {
  assistantMessageId?: string;
  skipNonFinal?: boolean;
  requireSuccess?: boolean;
}

interface MessageHistoryState {
  nextPage: number;
  hasMore: boolean;
  isLoadingOlder: boolean;
}

export interface ExternalChatActivity {
  agentId: string;
  state: "checking" | "running" | "saving";
  turnId?: string;
}

interface ChatState {
  conversations: Conversation[];
  activeConversationId: string | null;
  isStreaming: boolean;
  externalActivity: Record<string, ExternalChatActivity>;
  setExternalActivity: (id: string, activity: ExternalChatActivity | null) => void;
  streamingConversations: Map<string, StreamingState>;
  pendingMessage: string | null; // Message to auto-submit when the chat panel mounts
  contextUsageByConversation: Record<string,ContextUsageEventData>;
  conversationFilter: ConversationListFilter;
  conversationPage: number;
  conversationHasMore: boolean;
  isLoadingMoreConversations: boolean;
  messageHistory: Record<string, MessageHistoryState>;

  // Conversations with new responses the user hasn't viewed yet
  unviewedConversations: Set<string>;

  // Conversations where the agent is waiting for user input (HITL)
  inputRequiredConversations: Set<string>;

  // Actions
  createConversation: (
    agentId: string,
    options?: { title?: string; metadata?: Record<string, unknown>; activate?: boolean },
  ) => Promise<string>;
  setActiveConversation: (id: string | null) => void;
  addMessage: (conversationId: string, message: Omit<ChatMessage, "id" | "timestamp">, turnId?: string, messageId?: string) => string;
  updateMessage: (conversationId: string, messageId: string, updates: Partial<ChatMessage>) => void;
  appendToMessage: (conversationId: string, messageId: string, content: string) => void;
  truncateConversationFromMessage: (conversationId: string, messageId: string) => void;
  setStreaming: (streaming: boolean) => void;
  setConversationStreaming: (conversationId: string, state: StreamingState | null) => void;
  isConversationStreaming: (conversationId: string) => boolean;
  cancelConversationRequest: (conversationId: string) => void;
  /** Resolve a Stop whose cancellation reply arrives after the turn was fenced. */
  resolveDeferredStop: (conversationId: string, messageId: string, confirmed: boolean, runId: string | null) => void;
  // Stream events (for Dynamic Agents)
  addStreamEvent: (event: StreamEvent, conversationId?: string) => void;
  setContextUsage: (conversationId: string,usage: ContextUsageEventData) => void;
  clearStreamEvents: (conversationId?: string) => void;
  getConversationStreamEvents: (conversationId: string) => StreamEvent[];
  deleteConversation: (id: string, options?: { selectNext?: boolean }) => Promise<void>;
  clearAllConversations: () => void;
  getActiveConversation: () => Conversation | undefined;
  updateMessageFeedback: (conversationId: string, messageId: string, feedback: MessageFeedback) => void;
  updateConversationSharing: (conversationId: string, sharing: Conversation['sharing']) => void;
  updateConversationTitle: (conversationId: string, title: string) => Promise<void>;
  setPendingMessage: (message: string | null) => void;
  consumePendingMessage: () => string | null;
  loadConversationsFromServer: (options?: { filter?: ConversationListFilter; append?: boolean }) => Promise<void>; // Load conversations from server (MongoDB mode only)
  saveMessagesToServer: (conversationId: string, options?: SaveMessagesOptions) => Promise<void>; // Save messages to MongoDB after streaming
  loadMessagesFromServer: (conversationId: string, options?: { force?: boolean }) => Promise<void>; // Load messages from MongoDB when opening conversation
  loadOlderMessagesFromServer: (conversationId: string) => Promise<void>;
  evictOldMessageContent: (conversationId: string, messageIdsToEvict: string[]) => void; // Evict content from old messages to free memory

  // Unviewed conversation actions
  markConversationUnviewed: (conversationId: string) => void;
  clearConversationUnviewed: (conversationId: string) => void;
  hasUnviewedMessages: (conversationId: string) => boolean;

  // Input-required conversation actions (HITL)
  markConversationInputRequired: (conversationId: string) => void;
  clearConversationInputRequired: (conversationId: string) => void;
  isConversationInputRequired: (conversationId: string) => boolean;
}

interface DebugLocalConversation {
  id?: string;
  title?: string;
  messages?: Array<Partial<ChatMessage>>;
}

interface CaipeDebugTools {
  messages: () => unknown;
  compare: () => Promise<unknown>;
  mongo: () => Promise<unknown>;
  localStorage: () => void;
  storageMode: () => unknown;
}

declare global {
  interface Window {
    __caipeDebug?: CaipeDebugTools;
  }
}

const CONVERSATION_PAGE_SIZE = 30;
const MESSAGE_PAGE_SIZE = 10;

// Coalesce identical list requests while allowing a filter change to start immediately.
const conversationLoadsInFlight = new Map<string, Promise<void>>();

// NOTE: savedMessageIds / savedMessageState tracking removed.
// With the upsert-based API, saveMessagesToServer sends ALL messages every
// time and the server handles insert-or-update via message_id. This eliminates
// the "two sources of truth" drift that caused stale content in MongoDB.

// Track in-flight and recently completed message loads to prevent:
// 1. Concurrent requests for the same conversation
// 2. Rapid re-fetches caused by React re-render loops (useEffect → store update → re-render)
// Maps conversationId → timestamp of last completed load. Calls within the cooldown
// window are skipped unless force=true (manual reload).
const messageLoadState = new Map<string, { inFlight: boolean; lastLoadedAt: number }>();
const MESSAGE_LOAD_COOLDOWN_MS = 5000; // 5 second cooldown between automatic syncs

// Track event counts per conversation for periodic saves during long streaming sessions.
// When event count hits the threshold, a background save is triggered to avoid data loss
// if the user closes the tab or the browser crashes mid-stream.
const eventCountSinceLastSave = new Map<string, number>();
const PERIODIC_SAVE_EVENT_THRESHOLD = 20; // Save every 20 events during streaming (reduced from 50 for better crash recovery)

// Keep transcript reloads from replacing a completed answer while MongoDB is saving it.
const pendingTurnSaves = new Map<string, { startedAt: number; count: number }>();
const PENDING_SAVE_GRACE_MS = 5000; // 5 second grace period after streaming ends

function saveCompletedTurn(state: ChatState, conversationId: string, assistantMessageId?: string): void {
  const pending = pendingTurnSaves.get(conversationId) ?? { startedAt: Date.now(), count: 0 };
  pending.startedAt = Date.now();
  pending.count += 1;
  pendingTurnSaves.set(conversationId, pending);

  // Start saving while the completed turn is still current. A queued prompt can
  // append its own assistant message as soon as streaming stops.
  void state.saveMessagesToServer(conversationId, assistantMessageId ? { assistantMessageId } : undefined)
    .then(() => debugLog(`[ChatStore] Completed turn save for: ${conversationId.substring(0, 8)}`))
    .catch((error) => console.error('[ChatStore] Completed turn save failed:', error))
    .finally(() => {
      pending.count -= 1;
      if (pending.count === 0 && pendingTurnSaves.get(conversationId) === pending) {
        pendingTurnSaves.delete(conversationId);
      }
    });
}

// Serialize stream event for MongoDB storage (strip raw data, preserve structured fields)
function serializeStreamEvent(event: StreamEvent): StoredStreamEvent {
  return {
    id: event.id,
    timestamp: event.timestamp,
    type: event.type,
    taskId: event.taskId,
    isFinal: event.isFinal,
    namespace: event.namespace,
    // Structured event data
    toolData: event.toolData,
    warningData: event.warningData,
    inputRequiredData: event.inputRequiredData,
    // Content fields
    content: event.content,
    displayContent: event.displayContent,
    // HITL support
    contextId: event.contextId,
    metadata: event.metadata,
    // Omit event.raw to avoid circular refs and large payloads
  };
}

function deserializeMessages(rawItems: StoredMessage[]): ChatMessage[] {
  return rawItems.map((msg, idx) => {
    const streamEvents: StreamEvent[] = (msg.stream_events || msg.sse_events || []).map((event) => ({
      ...event,
      raw: event.raw ?? null,
      timestamp: new Date(event.timestamp),
    }));
    let isFinal = msg.metadata?.is_final != null ? Boolean(msg.metadata.is_final) : true;
    if (msg.role === 'assistant' && !isFinal) {
      const hasFollowUp = rawItems.slice(idx + 1).some((message) => message.role === 'user');
      if (hasFollowUp) isFinal = true;
    }

    const hasHitlForm = streamEvents.some((event) => event.type === 'input_required');
    // Older message APIs preserve artifacts even when they drop newer metadata.
    const rejection = msg.role === "assistant" && msg.metadata?.turn_status === "interrupted" &&
      msg.artifacts?.some(item => item?.type === "validation" && item.name === "ATTACHMENT_REJECTED");
    const attachments = (msg.artifacts || [])
      .filter((artifact) => artifact.type === 'attachment')
      .map((artifact) => {
        const data = artifact.data as { mime_type?: string; size?: number; data?: string };
        return {
          name: artifact.name,
          mime_type: data?.mime_type || 'application/octet-stream',
          ...(typeof data?.size === 'number' && { size: data.size }),
          ...(typeof data?.data === 'string' && { data: data.data }),
        };
      });

    return {
      id: msg.message_id || msg._id?.toString() || generateId(),
      role: msg.role as 'user' | 'assistant',
      content: msg.content,
      timestamp: new Date(msg.created_at),
      streamEvents: streamEvents.length > 0 ? streamEvents : undefined,
      isFinal,
      turnId: msg.metadata?.turn_id,
      taskId: msg.metadata?.task_id,
      autonomousRunId: msg.metadata?.run_id,
      autonomousMessageKind: msg.metadata?.kind,
      autonomousExecutionContextId: msg.metadata?.execution_context_id,
      turnStatus: msg.metadata?.turn_status as TurnStatus | undefined,
      ...((msg.metadata?.execution_error_code === "HARNESS_AGENT_NOT_READY" || msg.metadata?.execution_error_code === "ATTACHMENT_REJECTED")
        ? { error: msg.metadata.execution_error_code } : rejection ? { error: "ATTACHMENT_REJECTED" } : {}),
      // A non-final message may still be streaming in another tab. Only a
      // persisted terminal status can confirm that its response was interrupted.
      isInterrupted: !hasHitlForm && (
        Boolean(msg.metadata?.is_interrupted) || msg.metadata?.turn_status === 'interrupted'
      ),
      feedback: msg.feedback ? {
        type: msg.feedback.rating === 'positive'
          ? 'like' as const
          : msg.feedback.rating === 'negative'
            ? 'dislike' as const
            : null,
        submitted: true,
      } : undefined,
      senderEmail: msg.sender_email,
      senderName: msg.sender_name,
      senderImage: msg.sender_image,
      ...(attachments.length > 0 && { attachments }),
    };
  });
}

function mergeMessages(existing: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const replaysByTurn = new Map(existing.filter(message => message.isReadOnlyReplay && message.turnId)
    .map(message => [message.turnId, message]));
  const savedReplies = new Set(incoming.filter(message => message.role === 'assistant' && message.turnId).map(message => message.turnId));
  const messagesById = new Map(existing.filter(message => !message.isReadOnlyReplay || !savedReplies.has(message.turnId))
    .map((message) => [message.id, message]));
  for (const message of incoming) {
    const localMessage = messagesById.get(message.id) ?? (message.role === 'assistant' ? replaysByTurn.get(message.turnId) : undefined);
    messagesById.set(message.id, localMessage?.isFinal && !message.isFinal ? { ...localMessage, id: message.id } : message);
  }

  const ordered = [...messagesById.values()].sort(
    (a, b) => a.timestamp.getTime() - b.timestamp.getTime(),
  );
  return ordered.map((message, index) => {
    if (
      message.role === 'assistant' &&
      !message.isFinal &&
      ordered.slice(index + 1).some((candidate) => candidate.role === 'user')
    ) {
      return { ...message, isFinal: true, isInterrupted: false };
    }
    return message;
  });
}

async function requestConversationTitle(message: string, signal: AbortSignal): Promise<string | undefined> {
  const response = await fetch("/api/ai/assist", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ task: "conversation-title", context: { current_value: message.slice(0, MAX_TITLE_INPUT) } }),
    signal,
  });
  if (!response.ok) return;

  let content = "";
  for await (const frame of parseSSEStream(response)) {
    const event: { type?: string; text?: string } = JSON.parse(frame.data);
    const type = event.type ?? frame.event;
    if (type === "content" && typeof event.text === "string") content += event.text;
    if (type === "error" || content.length > 120) return;
    if (type === "done") return content.trim() || undefined;
  }
}

function createChatState(ephemeral = false): StateCreator<ChatState> {
  const pendingTitles = new Map<string, AbortController>();
  const storageModeForStore = () => ephemeral ? "localStorage" : getStorageMode();
  const rememberActiveConversation = (id: string | null) => {
    if (!ephemeral) persistLastActiveConversationId(id);
  };
  return (set, get) => ({
      conversations: [],
      activeConversationId: null,
      externalActivity: {},
      setExternalActivity: (id, activity) => set(state => {
        const next = { ...state.externalActivity };
        if (activity && state.conversations.some(c => c.id === id)) next[id] = activity;
        else delete next[id];
        return { externalActivity: next };
      }),
      isStreaming: false,
      streamingConversations: new Map<string, StreamingState>(),
      pendingMessage: null,
      contextUsageByConversation: {},
      conversationFilter: 'all',
      conversationPage: 0,
      conversationHasMore: false,
      isLoadingMoreConversations: false,
      messageHistory: {},
      unviewedConversations: new Set<string>(),
      inputRequiredConversations: new Set<string>(),

      createConversation: async (
        agentId: string,
        options?: { title?: string; metadata?: Record<string, unknown>; activate?: boolean },
      ) => {
        const storageMode = storageModeForStore();
        const normalizedAgentId = agentId.trim();
        const title = options?.title?.trim() || DEFAULT_CONVERSATION_TITLE;
        if (!normalizedAgentId) {
          throw new Error("agentId is required to create a chat conversation");
        }

        let id: string;

        if (storageMode === 'mongodb') {
          // MongoDB mode: server owns ID generation
          const result = await apiClient.createConversation({
            title,
            client_type: 'webui',
            agent_id: normalizedAgentId,
            ...(options?.metadata ? { metadata: options.metadata } : {}),
          });
          id = result.conversation._id;
        } else {
          // localStorage mode: generate locally
          id = generateId();
        }

        const newConversation: Conversation = {
          id,
          title,
          titleManuallySet: Boolean(options?.title?.trim()),
          createdAt: new Date(),
          updatedAt: new Date(),
          messages: [],
          streamEvents: [],
          participants: buildParticipants(normalizedAgentId),
          ...(options?.metadata ? { metadata: options.metadata } : {}),
        };

        // Update local state
        set((state: ChatState) => ({
          conversations: [newConversation, ...state.conversations],
          ...(options?.activate === false || state.conversationFilter === 'web' || state.conversationFilter === 'all'
            ? {}
            : { conversationFilter: 'all' as const, conversationPage: 1 }),
          ...(options?.activate === false ? {} : { activeConversationId: id }),
        }));
        if (options?.activate !== false) rememberActiveConversation(id);

        return id;
      },

      setActiveConversation: (id: string | null) => {
        const prev = get();
        const newUnviewed = new Set(prev.unviewedConversations);
        if (id) newUnviewed.delete(id);
        const newInputRequired = new Set(prev.inputRequiredConversations);
        if (id) newInputRequired.delete(id);
        set({
          activeConversationId: id,
          unviewedConversations: newUnviewed,
          inputRequiredConversations: newInputRequired,
        });
        rememberActiveConversation(id);
      },

      addMessage: (conversationId: string, message: Omit<ChatMessage, "id" | "timestamp">, turnId?: string, messageId?: string) => {
        const msgId = messageId || generateId();

        // Generate turnId for user messages, use provided turnId for assistant messages
        let messageTurnId = turnId;
        if (message.role === "user" && !turnId) {
          messageTurnId = generateId();
        }

        const newMessage: ChatMessage = {
          ...message,
          id: msgId,
          timestamp: new Date(),
          turnId: messageTurnId,
        };

        const conversation = get().conversations.find((c) => c.id === conversationId);
        const firstMessage = message.content.trim();
        const untitled = conversation?.title === DEFAULT_CONVERSATION_TITLE && !conversation.titleManuallySet;
        const ownedWebChat = (!conversation?.accessLevel || conversation.accessLevel === "owner") &&
          !conversation?.isSharedWithViewer && (!conversation?.source || conversation.source === "web");
        const newTitle = untitled && ownedWebChat && conversation.messages.length === 0 && message.role === "user" && firstMessage
          ? firstMessage.slice(0, 50).trim()
          : undefined;

        set((state: ChatState) => {
          return {
            conversations: state.conversations.map((conv: Conversation) =>
              conv.id === conversationId
                ? {
                    ...conv,
                    messages: [...conv.messages, newMessage],
                    updatedAt: new Date(),
                    title: newTitle || conv.title,
                  }
                : conv
            ),
          };
        });

        if (newTitle && !ephemeral) {
          const controller = new AbortController();
          pendingTitles.get(conversationId)?.abort();
          pendingTitles.set(conversationId, controller);
          const mongo = storageModeForStore() === "mongodb";
          const isProvisional = () => {
            const current = get().conversations.find((c) => c.id === conversationId);
            return !controller.signal.aborted && current?.title === newTitle && !current.titleManuallySet;
          };
          const replaceProvisional = (title: string, manuallySet?: boolean) => {
            if (!isProvisional()) return;
            set(state => ({
              conversations: state.conversations.map(c => c.id === conversationId
                ? { ...c, title, titleManuallySet: manuallySet }
                : c),
            }));
          };

          void (async () => {
            try {
              if (!isProvisional()) return;
              if (mongo) {
                await apiClient.updateConversation(conversationId, { title: newTitle, expected_title: DEFAULT_CONVERSATION_TITLE });
              }
              if (!isProvisional()) return;
              const title = await requestConversationTitle(firstMessage, controller.signal);
              if (!title || title === newTitle || !isProvisional()) return;
              if (mongo) {
                const saved = await apiClient.updateConversation(conversationId, { title, expected_title: newTitle });
                replaceProvisional(saved.title, saved.title_manually_set);
              } else {
                replaceProvisional(title);
              }
            } catch (error) {
              if (controller.signal.aborted) return;
              debugLog("[ChatStore] Automatic title unavailable", error);
              if (mongo && (error as { status?: number })?.status === 409 && isProvisional()) {
                const saved = await apiClient.getConversation(conversationId).catch(() => undefined);
                if (saved) replaceProvisional(saved.title, saved.title_manually_set);
              }
            } finally {
              if (pendingTitles.get(conversationId) === controller) pendingTitles.delete(conversationId);
            }
          })();
        }

        return msgId;
      },

      updateMessage: (conversationId: string, messageId: string, updates: Partial<ChatMessage>) => {
        set((state: ChatState) => ({
          conversations: state.conversations.map((conv: Conversation) =>
            conv.id === conversationId
              ? {
                  ...conv,
                  messages: conv.messages.map((msg: ChatMessage) =>
                    msg.id === messageId ? { ...msg, ...updates } : msg
                  ),
                  updatedAt: new Date(),
                }
              : conv
          ),
        }));
      },

      appendToMessage: (conversationId: string, messageId: string, content: string) => {
        set((state: ChatState) => ({
          conversations: state.conversations.map((conv: Conversation) =>
            conv.id === conversationId
              ? {
                  ...conv,
                  messages: conv.messages.map((msg: ChatMessage) =>
                    msg.id === messageId
                      ? { ...msg, content: msg.content + content }
                      : msg
                  ),
                }
              : conv
          ),
        }));
      },

      truncateConversationFromMessage: (conversationId: string, messageId: string) => {
        set((state: ChatState) => ({
          conversations: state.conversations.map((conversation: Conversation) => {
            if (conversation.id !== conversationId) return conversation;
            const messageIndex = conversation.messages.findIndex(
              (message: ChatMessage) => message.id === messageId,
            );
            if (messageIndex < 0) return conversation;
            return {
              ...conversation,
              messages: conversation.messages.slice(0, messageIndex),
              streamEvents: [],
              updatedAt: new Date(),
            };
          }),
        }));
      },

      setStreaming: (streaming: boolean) => {
        set({ isStreaming: streaming });
      },

      setConversationStreaming: (conversationId: string, state: StreamingState | null) => {
        const wasReadOnly = get().streamingConversations.get(conversationId)?.readOnly;
        set((prev: ChatState) => {
          const newMap = new Map(prev.streamingConversations);
          if (state) {
            newMap.set(conversationId, state);
            // Clear input-required when streaming resumes (user submitted input)
            const newInputRequired = new Set(prev.inputRequiredConversations);
            newInputRequired.delete(conversationId);
            debugLog(`[Store] Started streaming for conversation: ${conversationId}`);
            return {
              streamingConversations: newMap,
              isStreaming: true,
              inputRequiredConversations: newInputRequired,
            };
          }
          newMap.delete(conversationId);
          debugLog(`[Store] Stopped streaming for conversation: ${conversationId}, remaining: ${newMap.size}`);
          const newIsStreaming = newMap.size > 0;
          debugLog(`[Store] Global isStreaming: ${newIsStreaming}`);
          return {
            streamingConversations: newMap,
            isStreaming: newIsStreaming,
          };
        });

        // When streaming completes, save messages to MongoDB and mark unviewed
        if (!state && !ephemeral) {
          // Mark as unviewed if the user is looking at a different conversation
          const current = get();
          if (current.activeConversationId !== conversationId) {
            const newUnviewed = new Set(current.unviewedConversations);
            newUnviewed.add(conversationId);
            set({ unviewedConversations: newUnviewed });
            debugLog(`[Store] Marked conversation as unviewed: ${conversationId.substring(0, 8)}`);
          }

          eventCountSinceLastSave.delete(conversationId);
          if (!wasReadOnly) saveCompletedTurn(get(), conversationId);
        }
      },

      isConversationStreaming: (conversationId: string) => {
        return get().streamingConversations.has(conversationId);
      },

      cancelConversationRequest: (conversationId: string) => {
        const state = get();
        const streamingState = state.streamingConversations.get(conversationId);
        if (streamingState) {
          if (streamingState.readOnly || streamingState.stopping) return;
          // Get conversation to check if it's a Dynamic Agent
          const conv = state.conversations.find((c: Conversation) => c.id === conversationId);
          const dispatchedAdapter = streamingState.awaitingAdmission ? undefined : streamingState.streamAdapter;
          if (dispatchedAdapter && (dispatchedAdapter.canRecoverOnRefresh || streamingState.runId)) {
            const agentId = conv ? getAgentId(conv) : undefined;
            if (!agentId) return;
            const pending = { ...streamingState, stopping: true, stopError: undefined };
            set({ streamingConversations: new Map(get().streamingConversations).set(conversationId, pending) });
            // Target the run this turn was admitted as when the server has named
            // one, so a retry after a rejected Stop cannot cancel a newer turn.
            void dispatchedAdapter.cancelStream(conversationId, agentId, streamingState.runId ?? undefined).catch((error) => {
              console.error('[ChatStore] Backend cancel failed:', error);
              return false;
            }).then((accepted) => {
              // A completed response or a newer turn must not be changed by a
              // late cancellation reply. Keep following the current producer.
              if (get().streamingConversations.get(conversationId) !== pending) return;
              if (pending.disconnected && accepted) {
                get().resolveDeferredStop(conversationId, pending.messageId, true, pending.runId ?? null);
              } else if (!accepted) {
                set({ streamingConversations: new Map(get().streamingConversations).set(conversationId, {
                  ...pending, stopping: false, stopError: 'Could not confirm Stop. The response is still active; try again.',
                }) });
              }
            });
            return;
          }
          
          // For Dynamic Agents, send backend cancel request before aborting client
          let fencedCancel = false;
          if (dispatchedAdapter) {
            const agentId = conv ? getAgentId(conv) : undefined;
            if (agentId) {
              debugLog(`[ChatStore] Cancelling Dynamic Agent stream: conv=${conversationId.substring(0, 8)}, agent=${agentId}`);
              // The adapter reports canRecoverOnRefresh only after the server answers with a
              // durable run id, so the run may not exist yet and this cancel can land before it.
              // Leave the adapter a fence so it cancels the producer as soon as the server
              // admits it, instead of letting it run on with no client attached.
              const fence = dispatchedAdapter.requestCancelOnAdmission;
              // The adapter answers false when the stream was never admitted and
              // it closed the request itself: nothing is left to wait for.
              fencedCancel = fence ? fence.call(dispatchedAdapter, { conversationId, agentId }) === true : false;
              // Fire-and-forget backend cancel - the abort below will close the client connection
              if (!fencedCancel) void dispatchedAdapter.cancelStream(conversationId, agentId)
                .then((cancelled) => {
                  debugLog(`[ChatStore] Backend cancel result: cancelled=${cancelled}`);
                })
                .catch((error) => {
                  console.error('[ChatStore] Backend cancel failed:', error);
                });
            } else {
              console.warn(`[ChatStore] Cannot cancel backend stream: no agent participant found for conv=${conversationId.substring(0, 8)}`);
            }
          }

          if (fencedCancel) {
            // The run may not exist yet, so keep the turn registered in its
            // stopping state. The adapter reports the deferred cancellation
            // once the server admits the run, and a rejected one has to leave
            // the turn retryable instead of detaching it silently.
            set({ streamingConversations: new Map(get().streamingConversations).set(conversationId, {
              ...streamingState, stopping: true, stopError: undefined,
            }) });
            return;
          }

          // Nothing was fenced, so the turn is dead as soon as the client
          // connection closes. Resolve it through the same path a confirmed
          // deferred stop takes.
          get().resolveDeferredStop(conversationId, streamingState.messageId, true, null);
        }
      },

      resolveDeferredStop: (conversationId: string, messageId: string, confirmed: boolean, runId: string | null) => {
        const state = get();
        const current = state.streamingConversations.get(conversationId);
        // Only the turn that asked for this stop may be resolved by its reply,
        // so a late answer cannot touch a newer turn's registration.
        if (!current || current.messageId !== messageId) return;
        if (!confirmed) {
          set({ streamingConversations: new Map(state.streamingConversations).set(conversationId, {
            ...current,
            runId: runId ?? current.runId ?? null,
            stopping: false,
            stopError: 'Could not confirm Stop. The response is still active; try again.',
          }) });
          return;
        }
        // Abort the active stream (Dynamic Agent wrapper). With a fence armed the
        // request stays open until the server admits the run, because aborting it
        // would reject the fetch that carries the run id and the producer would
        // keep running with no client. The adapter aborts itself once it cancels.
        current.client.abort();
        // Remove from streaming map
        const newMap = new Map(state.streamingConversations);
        newMap.delete(conversationId);
        set({
          streamingConversations: newMap,
          isStreaming: newMap.size > 0,
        });
        // Mark the message as cancelled with interrupted status
        const conv = state.conversations.find((c: Conversation) => c.id === conversationId);
        const msg = conv?.messages.find((m: ChatMessage) => m.id === messageId);
        if (msg && !msg.isFinal) {
          // CRITICAL: Copy conversation-level streamEvents to the message for persistence.
          // During streaming, events are collected at conversation.streamEvents. When we cancel,
          // we must attach them to the message so historical messages render timelines correctly.
          const turnStreamEvents = conv?.streamEvents || [];
          if (!current.awaitingAdmission) state.appendToMessage(conversationId, messageId, "\n\n*Request cancelled*");
          state.updateMessage(conversationId, messageId, {
            isFinal: true,
            turnStatus: current.awaitingAdmission ? "cancelled" : "interrupted",
            streamEvents: turnStreamEvents.length > 0 ? turnStreamEvents : undefined,
          });
        }

        if (ephemeral) return;
        eventCountSinceLastSave.delete(conversationId);
        saveCompletedTurn(get(), conversationId, messageId);
      },

      // ═══════════════════════════════════════════════════════════════
      // Stream Events (for Dynamic Agents)
      // ═══════════════════════════════════════════════════════════════

      addStreamEvent: (event: StreamEvent, conversationId?: string) => {
        const convId = conversationId || get().activeConversationId;
        if (!convId) return;

        set((prev: ChatState) => {
          return {
            conversations: prev.conversations.map((c: Conversation) =>
              c.id === convId
                ? {
                    ...c,
                    streamEvents: [...(c.streamEvents || []), event],
                  }
                : c
            ),
          };
        });

        // Mark conversation as input-required when an input_required event arrives
        if (event.type === 'input_required') {
          const current = get();
          const newInputRequired = new Set(current.inputRequiredConversations);
          newInputRequired.add(convId);
          set({ inputRequiredConversations: newInputRequired });
          debugLog(`[Store] Marked conversation as input-required: ${convId.substring(0, 8)}`);
        }

        if (ephemeral) return;

        // Periodic save: trigger a background save every PERIODIC_SAVE_EVENT_THRESHOLD
        // events to avoid data loss during long streaming sessions.
        const count = (eventCountSinceLastSave.get(convId) || 0) + 1;
        eventCountSinceLastSave.set(convId, count);
        if (count >= PERIODIC_SAVE_EVENT_THRESHOLD) {
          eventCountSinceLastSave.set(convId, 0);
          debugLog(`[ChatStore] Periodic save triggered after ${PERIODIC_SAVE_EVENT_THRESHOLD} events for: ${convId}`);
          get().saveMessagesToServer(convId, { skipNonFinal: true }).catch((error) => {
            console.error('[ChatStore] Periodic save failed:', error);
          });
        }
      },

      setContextUsage: (conversationId: string,usage: ContextUsageEventData) => {
        set((state: ChatState) => ({
          contextUsageByConversation: {
            ...state.contextUsageByConversation,
            [conversationId]: usage,
          },
        }));
      },

      clearStreamEvents: (conversationId?: string) => {
        if (conversationId) {
          set((prev: ChatState) => ({
            conversations: prev.conversations.map((conv: Conversation) =>
              conv.id === conversationId
                ? {
                    ...conv,
                    streamEvents: [],
                  }
                : conv
            ),
          }));
        }
      },

      getConversationStreamEvents: (conversationId: string) => {
        const conv = get().conversations.find((c: Conversation) => c.id === conversationId);
        return conv?.streamEvents || [];
      },

      deleteConversation: async (id: string, options?: { selectNext?: boolean }) => {
        const storageMode = await storageModeForStore();

        // Snapshot for rollback. The removal below is optimistic, so a server
        // rejection (e.g. a conversation shared with — but not owned by — the
        // viewer, which returns 403) must not leave the row hidden locally
        // while it still exists on the server: it would silently reappear on
        // the next hydrate.
        const previousState = get();
        const removedConversation = previousState.conversations.find((c: Conversation) => c.id === id);
        const removedIndex = previousState.conversations.findIndex((c: Conversation) => c.id === id);
        const previousActiveId = previousState.activeConversationId;

        // Delete from local state first (instant UI update)
        set((state: ChatState) => {
          const wasActiveConversation = state.activeConversationId === id;

          // Find the index of the conversation being deleted
          const deletedIndex = state.conversations.findIndex((c: Conversation) => c.id === id);
          const newConversations = state.conversations.filter((c: Conversation) => c.id !== id);

          // If this was the active conversation, select the next one intelligently
          let newActiveId = state.activeConversationId;
          if (wasActiveConversation && options?.selectNext === false) newActiveId = null;
          if (wasActiveConversation && options?.selectNext !== false) {
            if (newConversations.length === 0) {
              // No conversations left
              newActiveId = null;
            } else if (deletedIndex >= newConversations.length) {
              // Was last in list, select the new last one (previous conversation)
              newActiveId = newConversations[newConversations.length - 1].id;
            } else {
              // Select the conversation that took the deleted one's place (next in list)
              newActiveId = newConversations[deletedIndex].id;
            }
          }

          return {
            conversations: newConversations,
            externalActivity: Object.fromEntries(Object.entries(state.externalActivity).filter(([key]) => key !== id)),
            activeConversationId: newActiveId,
            contextUsageByConversation: Object.fromEntries(
              Object.entries(state.contextUsageByConversation).filter(([conversationId]) => conversationId !== id),
            ),
          };
        });
        const nextActiveId = get().activeConversationId;
        rememberActiveConversation(nextActiveId);

        // In MongoDB mode, also delete from server
        if (storageMode === 'mongodb') {
          try {
            await apiClient.deleteConversation(id);
            debugLog('[ChatStore] Deleted conversation from MongoDB:', id);
          } catch (error) {
            // 404 is expected for conversations that were never saved to MongoDB
            if (isConversationMissingError(error)) {
              debugLog('[ChatStore] Conversation not in MongoDB (expected for new conversations):', id);
              return;
            }

            // The server still holds the conversation — restore it so the list
            // matches the server, and let the caller report the failure.
            console.error('[ChatStore] Failed to delete from MongoDB:', error);
            if (removedConversation) {
              set((state: ChatState) => {
                if (state.conversations.some((c: Conversation) => c.id === id)) return state;
                const restored = [...state.conversations];
                restored.splice(Math.min(Math.max(removedIndex, 0), restored.length), 0, removedConversation);
                return {
                  conversations: restored,
                  // Only undo the auto-advance this call made; leave any
                  // selection the user changed in the meantime alone.
                  activeConversationId:
                    state.activeConversationId === nextActiveId
                      ? previousActiveId
                      : state.activeConversationId,
                };
              });
              rememberActiveConversation(get().activeConversationId);
            }
            throw error;
          }
        }
      },

      clearAllConversations: () => {
        set({
          conversations: [],
          activeConversationId: null,
          contextUsageByConversation: {},
          externalActivity: {},
        });
        rememberActiveConversation(null);
      },

      getActiveConversation: () => {
        const state = get();
        return state.conversations.find((c: Conversation) => c.id === state.activeConversationId);
      },

      updateMessageFeedback: (conversationId: string, messageId: string, feedback: MessageFeedback) => {
        set((state: ChatState) => ({
          conversations: state.conversations.map((conv: Conversation) =>
            conv.id === conversationId
              ? {
                  ...conv,
                  messages: conv.messages.map((msg: ChatMessage) =>
                    msg.id === messageId ? { ...msg, feedback } : msg
                  ),
                  updatedAt: new Date(),
                }
              : conv
          ),
        }));
      },

      updateConversationSharing: (conversationId: string, sharing: Conversation['sharing']) => {
        let didUpdate = false;
        set((state: ChatState) => {
          const conversation = state.conversations.find((conv) => conv.id === conversationId);
          if (!conversation || sharingEqual(conversation.sharing, sharing)) return state;

          didUpdate = true;
          return {
            conversations: state.conversations.map((conv: Conversation) =>
              conv.id === conversationId
                ? {
                    ...conv,
                    sharing,
                    updatedAt: new Date(),
                  }
                : conv
            ),
          };
        });
        if (didUpdate) {
          debugLog('[ChatStore] Updated conversation sharing:', conversationId, sharing);
        }
      },

      updateConversationTitle: async (conversationId: string, title: string) => {
        pendingTitles.get(conversationId)?.abort();
        const storageMode = storageModeForStore();

        // Update local state immediately (optimistic update)
        set((state: ChatState) => ({
          conversations: state.conversations.map((conv: Conversation) =>
            conv.id === conversationId
              ? {
                  ...conv,
                  title,
                  titleManuallySet: true,
                  updatedAt: new Date(),
                }
              : conv
          ),
        }));

        // In MongoDB mode, also update on server
        if (storageMode === 'mongodb') {
          try {
            await apiClient.updateConversation(conversationId, { title });
            debugLog('[ChatStore] Updated conversation title in MongoDB:', conversationId, title);
          } catch (error) {
            console.error('[ChatStore] Failed to update conversation title in MongoDB:', error);
            // Revert optimistic update on error
            set((state) => ({
              conversations: state.conversations.map((conv) =>
                conv.id === conversationId
                  ? {
                      ...conv,
                      title: state.conversations.find(c => c.id === conversationId)?.title || "New Conversation",
                    }
                  : conv
              ),
            }));
          }
        }
      },

      setPendingMessage: (message) => {
        set({ pendingMessage: message });
      },

      consumePendingMessage: () => {
        const state = get();
        const message = state.pendingMessage;
        if (message) {
          set({ pendingMessage: null });
        }
        return message;
      },

      loadConversationsFromServer: async (options) => {
        const storageMode = storageModeForStore();

        // Only load from server in MongoDB mode
        if (storageMode !== 'mongodb') {
          debugLog('[ChatStore] localStorage mode - no server sync needed');
          return;
        }

        const currentState = get();
        const filter = options?.filter ?? currentState.conversationFilter;
        const append = options?.append ?? false;
        const page = append ? currentState.conversationPage + 1 : 1;
        if (append && (!currentState.conversationHasMore || currentState.isLoadingMoreConversations)) {
          return;
        }

        set({
          conversationFilter: filter,
          conversationPage: append ? currentState.conversationPage : 0,
          conversationHasMore: append ? currentState.conversationHasMore : false,
          isLoadingMoreConversations: append,
        });

        const requestKey = `${filter}:${page}`;
        const existingRequest = conversationLoadsInFlight.get(requestKey);
        if (existingRequest) {
          debugLog('[ChatStore] Joining in-flight conversation load:', requestKey);
          return existingRequest;
        }

        const request = (async () => {
          try {
            debugLog(`[ChatStore] Loading ${filter} conversations from MongoDB (page ${page})...`);
            let response;
            try {
              response = await apiClient.getConversations({
                page,
                page_size: CONVERSATION_PAGE_SIZE,
                source: filter,
                client_type: filter === 'api' || filter === 'all' ? null : 'webui',
              });
            } catch (apiError) {
            // Check if it's an auth error (expected when not logged in)
            const errorMessage = apiError instanceof Error ? apiError.message : String(apiError);
            if (errorMessage.includes('Unauthorized') || errorMessage.includes('401')) {
              debugLog('[ChatStore] User not authenticated - using local storage only');
            } else {
              console.error('[ChatStore] API call failed:', {
                error: apiError,
                errorMessage,
                errorStack: apiError instanceof Error ? apiError.stack : undefined
              });
            }
            // Don't clear conversations on API error - preserve what we have
              return;
            }

          debugLog('[ChatStore] API Response:', {
            responseType: typeof response,
            responseIsNull: response === null,
            responseIsUndefined: response === undefined,
            responseIsEmpty: response && Object.keys(response).length === 0,
            hasItems: !!response?.items,
            itemsLength: response?.items?.length,
            total: response?.total,
            page: response?.page,
            pageSize: response?.page_size,
            hasMore: response?.has_more,
            keys: response ? Object.keys(response) : [],
            fullResponse: JSON.stringify(response).substring(0, 500)
          });

          // Validate response structure
          // API client extracts data, so response is PaginatedResponse: { items: [...], total, page, page_size, has_more }
          if (!response || (typeof response === 'object' && Object.keys(response).length === 0)) {
            console.error('[ChatStore] No response or empty response from MongoDB API');
            // Don't clear conversations - preserve what we have
            return;
          }

          if (!response.items || !Array.isArray(response.items)) {
            console.error('[ChatStore] Invalid response structure from MongoDB API:', {
              response,
              responseType: typeof response,
              hasItems: !!response?.items,
              isArray: Array.isArray(response?.items),
              keys: response ? Object.keys(response) : [],
              stringified: JSON.stringify(response).substring(0, 500)
            });
            // Don't clear existing conversations on invalid response
            return;
          }

          const serverItems = response.items;
          debugLog(`[ChatStore] Received ${serverItems.length} conversations from server (total: ${response.total})`);

          // MongoDB is the sole source of truth for the conversation list.
          // Messages start empty — loadMessagesFromServer fills them when the
          // conversation is opened. Only preserve local-only conversations that
          // are actively streaming (just created, server hasn't caught up).
          // Ignore a response that arrived after the user selected another filter.
          if (get().conversationFilter !== filter) return;
          const latestState = get();
          const conversationsAtRequest = new Map(currentState.conversations.map(conv => [conv.id, conv]));

          // Convert server items to local Conversation format
          const serverConversations: Conversation[] = serverItems.map((conv) => {
            // Preserve in-memory messages and events when:
            // 1. The conversation is actively streaming (live stream buffer), OR
            // 2. The conversation already has messages loaded in memory (avoid
            //    discarding data that loadMessagesFromServer already fetched —
            //    otherwise switching tabs wipes the active conversation's content
            //    and the cooldown prevents an immediate re-fetch).
            const isStreaming = latestState.streamingConversations.has(conv._id);
            const isActive = latestState.activeConversationId === conv._id;
            const localConv = latestState.conversations.find(c => c.id === conv._id);
            const hasLoadedMessages = localConv && localConv.messages.length > 0;

            const serverTitle = conv.title?.trim() ? conv.title : DEFAULT_CONVERSATION_TITLE;
            const requestedConv = conversationsAtRequest.get(conv._id);
            // A list read can finish after a rename or before the server sees the provisional title.
            const preserveLocalTitle = localConv && (
              (requestedConv && (localConv.title !== requestedConv.title ||
                localConv.titleManuallySet !== requestedConv.titleManuallySet) &&
                (!conv.title_manually_set || localConv.titleManuallySet)) ||
              (pendingTitles.has(conv._id) && serverTitle === DEFAULT_CONVERSATION_TITLE && !conv.title_manually_set)
            );

            return {
              id: conv._id,
              title: preserveLocalTitle ? localConv.title : serverTitle,
              titleManuallySet: preserveLocalTitle ? localConv.titleManuallySet : conv.title_manually_set,
              createdAt: new Date(conv.created_at),
              updatedAt: new Date(conv.updated_at),
              // Preserve messages/events when streaming, already loaded, or actively
              // being viewed (prevents race with concurrent loadMessagesFromServer)
              messages: (isStreaming || hasLoadedMessages || isActive) && localConv ? localConv.messages : [],
              streamEvents: (isStreaming || hasLoadedMessages || isActive) && localConv ? (localConv.streamEvents || []) : [],
              participants: conv.participants || [],
              owner_id: conv.owner_id,
              accessLevel: conv.access_level,
              isSharedWithViewer: conv.viewer_has_shared_access,
              sharing: conv.sharing,
              source: conv.source,
              task_id: conv.task_id,
              run_id: conv.run_id,
              metadata: conv.metadata,
            };
          });

          const serverIds = new Set(serverConversations.map(c => c.id));
          const localOnlyPreserved = latestState.conversations.filter(
            conv => !serverIds.has(conv.id) && (
              append ||
              latestState.streamingConversations.has(conv.id) ||
              conv.id === latestState.activeConversationId
            )
          );

          if (localOnlyPreserved.length > 0) {
            debugLog(`[ChatStore] Keeping ${localOnlyPreserved.length} local-only conversations (streaming or active audit/shared)`);
          }

          const allConversations = [...serverConversations, ...localOnlyPreserved];
          const sortedConversations = allConversations.sort(
            (a, b) => b.updatedAt.getTime() - a.updatedAt.getTime()
          );

          // Check if active conversation was deleted on another device
          const activeId = latestState.activeConversationId;
          const activeStillExists = activeId ? sortedConversations.some(c => c.id === activeId) : true;

          set({
            conversations: sortedConversations,
            conversationPage: page,
            conversationHasMore: response.has_more,
            ...(activeId && !activeStillExists ? {
              activeConversationId: sortedConversations.length > 0 ? sortedConversations[0].id : null,
            } : {}),
          });

          if (activeId && !activeStillExists) {
            rememberActiveConversation(get().activeConversationId);
            debugLog(`[ChatStore] Active conversation ${activeId.substring(0, 8)} was deleted on another device, switching to first conversation`);
          }

          debugLog(`[ChatStore] Loaded ${serverConversations.length} conversations from MongoDB (${localOnlyPreserved.length} local-only preserved)`);
          } catch (error) {
            console.error('[ChatStore] Failed to load conversations from MongoDB:', error);
            console.error('[ChatStore] Error details:', {
              error,
              errorMessage: error instanceof Error ? getErrorMessage(error, "") : String(error),
              errorStack: error instanceof Error ? error.stack : undefined
            });
            // Don't clear conversations on error - preserve what we have
          } finally {
            conversationLoadsInFlight.delete(requestKey);
            if (get().conversationFilter === filter) {
              set({ isLoadingMoreConversations: false });
            }
          }
        })();

        conversationLoadsInFlight.set(requestKey, request);
        return request;
      },

      // Save messages to MongoDB via upsert (idempotent).
      // The API uses updateOne + upsert on message_id, so this can be called
      // multiple times safely — periodic saves during streaming AND the final
      // save after streaming completes all go through the same code path.
      // No localStorage cache, no "saved vs stale" tracking needed.
      //
      // Options:
      //   assistantMessageId: Select a specific turn even if a newer turn has started.
      //   requireSuccess: Reject on a failed write so a new run cannot start
      //     without the persisted user turn needed to recover it after tab close.
      //   skipNonFinal: When true, skip saving assistant messages that don't have
      //     isFinal=true. Used by periodic saves during streaming to avoid writing
      //     stale intermediate content to MongoDB. The final save (after streaming
      //     ends) omits this flag so the correct final content is written.
      saveMessagesToServer: async (conversationId: string, options?: SaveMessagesOptions) => {
        const storageMode = storageModeForStore();
        if (storageMode !== 'mongodb') return;

        const state = get();
        const conv = state.conversations.find((c: Conversation) => c.id === conversationId);
        if (!conv || conv.messages.length === 0) return;
        if (conv.accessLevel === 'shared_readonly' || conv.accessLevel === 'admin_audit' ||
            state.streamingConversations.get(conversationId)?.readOnly) return;

        // Stream events during streaming are stored at the conversation level
        // (conv.streamEvents) via addStreamEvent(). To persist them to MongoDB,
        // we attach the conversation-level events to the last assistant message
        // being saved (the one that was just streamed).
        const convStreamEvents = conv.streamEvents || [];
        const persistableStreamEvents = convStreamEvents.filter(
          (event: StreamEvent) => event.type !== "context_usage",
        );
        const lastAssistantIdx = (() => {
          for (let i = conv.messages.length - 1; i >= 0; i--) {
            if (conv.messages[i].role === 'assistant') return i;
          }
          return -1;
        })();

        const toolStartCount = convStreamEvents.filter((e: StreamEvent) => e.type === 'tool_start').length;
        const toolEndCount = convStreamEvents.filter((e: StreamEvent) => e.type === 'tool_end').length;
        debugLog(`[Stream-DEBUG] saveMessagesToServer: conv=${conversationId.substring(0, 8)}, msgs=${conv.messages.length}, streamEvents=${convStreamEvents.length} (${toolStartCount} tool_starts, ${toolEndCount} tool_ends), lastAssistantIdx=${lastAssistantIdx}`);

        let savedCount = 0;

        // Only save one turn. A queued batch can contain several user
        // bubbles sharing one turn ID and one assistant response.
        // Messages are append-only: older messages were already persisted by prior
        // saveMessagesToServer calls. Re-saving them all is wasteful and causes
        // request spam (one POST per message × every turn).
        const assistantIdx = options?.assistantMessageId
          ? conv.messages.findIndex(msg => msg.role === 'assistant' && msg.id === options.assistantMessageId)
          : lastAssistantIdx;
        if (options?.assistantMessageId && assistantIdx < 0) return;
        const assistantMsg = assistantIdx >= 0 ? conv.messages[assistantIdx] : null;
        if (assistantMsg?.isReadOnlyReplay) return;
        const messagesToSave: { msg: typeof conv.messages[0]; idx: number }[] = [];
        const currentTurnId = assistantMsg?.turnId;
        if (currentTurnId) {
          conv.messages.forEach((message, index) => {
            if (message.role === 'user' && message.turnId === currentTurnId) {
              messagesToSave.push({ msg: message, idx: index });
            }
          });
        } else {
          const lastUserIdx = options?.assistantMessageId ? assistantIdx - 1 : conv.messages.length - 1;
          for (let index = lastUserIdx; index >= 0; index -= 1) {
            if (conv.messages[index].role === 'user') {
              messagesToSave.push({ msg: conv.messages[index], idx: index });
              break;
            }
          }
        }
        if (assistantMsg) messagesToSave.push({ msg: assistantMsg, idx: assistantIdx });

        for (const { msg, idx } of messagesToSave) {
          // PERIODIC SAVE GUARD: Skip non-final assistant messages during
          // periodic saves. These messages contain intermediate streaming
          // content that would overwrite (poison) MongoDB. The correct final
          // content is written only by the post-stream save (which omits
          // skipNonFinal), ensuring MongoDB always ends up with the right data.
          if (options?.skipNonFinal && msg.role === 'assistant' && !msg.isFinal) {
            debugLog(`[ChatStore] Periodic save: skipping non-final assistant message ${msg.id.substring(0, 8)} (intermediate streaming content)`);
            continue;
          }

          try {
            // Attach conversation-level stream events to the last assistant message.
            let serializedStreamEvents: StoredStreamEvent[] | undefined;
            if (idx === lastAssistantIdx && persistableStreamEvents.length > 0) {
              serializedStreamEvents = persistableStreamEvents.map(serializeStreamEvent);
              debugLog(`[ChatStore] Attaching ${persistableStreamEvents.length} conversation-level stream events to assistant message ${msg.id}`);
            }

            // Persist user attachments as artifacts so the upload stays in the
            // transcript across reloads. Inline base64 is capped: above the
            // cap we keep name/mime/size but drop the data (a document chip
            // still renders) to avoid bloating conversation documents.
            const attachmentArtifacts: Artifact[] | undefined = msg.attachments?.length
              ? msg.attachments.map((att) => {
                  const persistData = att.data != null
                    && (att.size == null || att.size <= MAX_INLINE_PERSIST_BYTES);
                  return {
                    type: "attachment",
                    name: att.name,
                    data: {
                      mime_type: att.mime_type,
                      ...(att.size != null && { size: att.size }),
                      ...(persistData && { data: att.data }),
                    },
                  };
                })
              : undefined;

            // The API does upsert on message_id — inserts on first call,
            // updates content/metadata/events on subsequent calls.
            await apiClient.addMessage(conversationId, {
              message_id: msg.id,
              role: msg.role,
              content: msg.content,
              // Include sender identity so shared conversations attribute messages correctly.
              // These are set in $setOnInsert on the API side (immutable after first write).
              ...(msg.senderEmail && { sender_email: msg.senderEmail }),
              ...(msg.senderName && { sender_name: msg.senderName }),
              ...(msg.senderImage && { sender_image: msg.senderImage }),
              metadata: {
                turn_id: msg.turnId || `turn-${Date.now()}`,
                is_final: msg.isFinal ?? false,
                ...(msg.taskId && { task_id: msg.taskId }),
                ...(msg.isInterrupted && { is_interrupted: msg.isInterrupted }),
                ...(msg.turnStatus && { turn_status: msg.turnStatus }),
                ...((msg.error === "HARNESS_AGENT_NOT_READY" || msg.error === "ATTACHMENT_REJECTED") && { execution_error_code: msg.error }),
                // agent_name + latency_ms power the Insights "Favorite Agents"
                // and response-time analytics. Set on the finalized assistant
                // message by DynamicAgentChatPanel.finalizeStreamLoop.
                ...(msg.agentName && { agent_name: msg.agentName }),
                ...(msg.latencyMs != null && { latency_ms: msg.latencyMs }),
              },
              stream_events: serializedStreamEvents,
              ...(msg.role === "assistant" && msg.error === "ATTACHMENT_REJECTED"
                ? { artifacts: [{ type: "validation", name: "ATTACHMENT_REJECTED", data: {} }] }
                : attachmentArtifacts && { artifacts: attachmentArtifacts }),
            });

            savedCount++;
          } catch (error) {
            console.error(`[ChatStore] Failed to save message ${msg.id}:`, getErrorMessage(error, ""));
            if (options?.requireSuccess) throw error;
          }
        }

        debugLog(`[ChatStore] Upserted ${savedCount} messages (current turn) to MongoDB`);
      },

      // Load messages from MongoDB when opening a conversation.
      // This is called every time a conversation page is navigated to in MongoDB mode.
      // It merges server data (new messages, events) with local state, so it's safe
      // to call multiple times — it won't lose local-only state like feedback.
      loadMessagesFromServer: async (conversationId: string, options?: { force?: boolean }) => {
        const storageMode = storageModeForStore();
        if (storageMode !== 'mongodb') return;

        const loadState = messageLoadState.get(conversationId);
        const force = options?.force ?? false;

        // Prevent concurrent loads for the same conversation
        if (loadState?.inFlight) {
          debugLog('[ChatStore] Already loading messages for:', conversationId);
          return;
        }

        // CRITICAL: Skip if a post-streaming save is pending.
        // When streaming ends, the correct final content is in the Zustand store
        // but not yet saved to MongoDB. If we fetch from MongoDB now, we'd
        // overwrite the correct in-memory state with stale intermediate content.
        // Only force=true (manual reload) can bypass this guard.
        if (!force) {
          const savePendingSince = pendingTurnSaves.get(conversationId)?.startedAt;
          if (savePendingSince) {
            const elapsed = Date.now() - savePendingSince;
            if (elapsed < PENDING_SAVE_GRACE_MS) {
              debugLog(`[ChatStore] Skipping load — save pending for ${conversationId.substring(0, 8)} (${elapsed}ms ago, grace ${PENDING_SAVE_GRACE_MS}ms)`);
              return;
            }
            // Grace period expired but flag wasn't cleared (save may have failed silently)
            pendingTurnSaves.delete(conversationId);
          }
        }

        // Skip if recently loaded (within cooldown) unless force=true (manual reload)
        if (!force && loadState?.lastLoadedAt) {
          const elapsed = Date.now() - loadState.lastLoadedAt;
          if (elapsed < MESSAGE_LOAD_COOLDOWN_MS) {
            debugLog(`[ChatStore] Skipping reload for ${conversationId} (loaded ${elapsed}ms ago, cooldown ${MESSAGE_LOAD_COOLDOWN_MS}ms)`);
            return;
          }
        }

        messageLoadState.set(conversationId, { inFlight: true, lastLoadedAt: loadState?.lastLoadedAt ?? 0 });

        try {
          debugLog(`[ChatStore] Loading messages from MongoDB for: ${conversationId}`);
          const response = await apiClient.getMessages(conversationId, {
            page: 1,
            page_size: MESSAGE_PAGE_SIZE,
            order: 'latest',
          });

          if (!response?.items || response.items.length === 0) {
            debugLog('[ChatStore] No messages found in MongoDB for:', conversationId);
            set((state: ChatState) => ({
              messageHistory: {
                ...state.messageHistory,
                [conversationId]: { nextPage: 2, hasMore: false, isLoadingOlder: false },
              },
            }));
            return;
          }

          const messages = deserializeMessages(response.items);
          set((state: ChatState) => ({
            messageHistory: {
              ...state.messageHistory,
              [conversationId]: {
                nextPage: 2,
                hasMore: response.has_more,
                isLoadingOlder: false,
              },
            },
          }));

          // Reconstruct streamEvents for the timeline / Tasks / Debug panels.
          // Only use events from the LAST assistant message (current/latest turn),
          // matching the live-streaming behavior where clearStreamEvents() is called
          // at the start of each new turn. This prevents completed tools from
          // old turns from accumulating in the Tasks panel.
          //
          // CRITICAL: If the conversation is currently streaming, do NOT overwrite
          // streamEvents — they were cleared at the start of the new turn and are
          // being populated from the live stream. Overwriting them with MongoDB
          // data would restore the PREVIOUS turn's events.
          const isCurrentlyStreaming = get().streamingConversations.has(conversationId);
          const lastAssistantMsg = [...messages].reverse().find(m => m.role === 'assistant');
          const lastTurnStreamEvents: StreamEvent[] = lastAssistantMsg?.streamEvents || [];

          const toolStartCount = lastTurnStreamEvents.filter((e: StreamEvent) => e.type === 'tool_start').length;
          const toolEndCount = lastTurnStreamEvents.filter((e: StreamEvent) => e.type === 'tool_end').length;
          debugLog(`[Stream-DEBUG] loadMessagesFromServer: conv=${conversationId.substring(0, 8)}, msgs=${messages.length}, lastAssistant=${lastAssistantMsg?.id?.substring(0, 8) ?? 'NONE'}, lastTurnStreamEvents=${lastTurnStreamEvents.length} (${toolStartCount} tool_starts, ${toolEndCount} tool_ends), isStreaming=${isCurrentlyStreaming}`);

          if (isCurrentlyStreaming) {
            // Conversation is actively streaming — the in-memory Zustand state is the
            // live buffer being built by the stream. Don't overwrite it with stale MongoDB
            // data. Only merge stream events from MongoDB into local messages that lack them.
            debugLog(`[Stream-DEBUG] ⚠️ loadMessagesFromServer: conversation is streaming — merging events only, preserving live messages`);

            const serverEventsByMsgId = new Map<string, StreamEvent[]>();
            for (const msg of messages) {
              if (msg.streamEvents && msg.streamEvents.length > 0) {
                serverEventsByMsgId.set(msg.id, msg.streamEvents);
              }
            }

            set((state: ChatState) => ({
              conversations: state.conversations.map((c: Conversation) =>
                c.id === conversationId
                  ? {
                      ...c,
                      // Don't overwrite conversation-level streamEvents during streaming
                      messages: c.messages.map((localMsg: ChatMessage) => {
                        const serverEvents = serverEventsByMsgId.get(localMsg.id);
                        if (serverEvents && (!localMsg.streamEvents || localMsg.streamEvents.length === 0)) {
                          return { ...localMsg, streamEvents: serverEvents };
                        }
                        return localMsg;
                      }),
                    }
                  : c
              ),
            }));
          } else {
            // Not streaming — MongoDB is the source of truth, but we must
            // guard against a race where periodic saves wrote stale intermediate
            // content.  If a local message is already marked isFinal=true but
            // MongoDB still has isFinal=false (periodic save hadn't been
            // overwritten by the final save yet), keep the local version to
            // prevent the UI from regressing to stale content.
            set((state: ChatState) => {
              const existingConv = state.conversations.find((c: Conversation) => c.id === conversationId);
              const mergedMessages = mergeMessages(existingConv?.messages ?? [], messages);

              return {
                conversations: state.conversations.map((c: Conversation) =>
                  c.id === conversationId
                    ? {
                        ...c,
                        messages: mergedMessages,
                        streamEvents: lastTurnStreamEvents,
                      }
                    : c
                ),
              };
            });

            debugLog(`[ChatStore] Loaded ${messages.length} messages with ${lastTurnStreamEvents.length} stream events from MongoDB for: ${conversationId}`);
          }

        } catch (error) {
          if (getErrorMessage(error, "")?.includes('401') || getErrorMessage(error, "")?.includes('Unauthorized')) {
            debugLog('[ChatStore] Not authenticated, skipping message load');
          } else if (getErrorMessage(error, "")?.includes('404')) {
            debugLog('[ChatStore] Conversation not found in MongoDB (normal for new conversations)');
          } else {
            console.error('[ChatStore] Failed to load messages from MongoDB:', error);
          }
        } finally {
          messageLoadState.set(conversationId, { inFlight: false, lastLoadedAt: Date.now() });
        }
      },

      loadOlderMessagesFromServer: async (conversationId: string) => {
        if (storageModeForStore() !== 'mongodb') return;

        const history = get().messageHistory[conversationId];
        if (!history) {
          await get().loadMessagesFromServer(conversationId);
          return;
        }
        if (!history.hasMore || history.isLoadingOlder) return;

        set((state: ChatState) => ({
          messageHistory: {
            ...state.messageHistory,
            [conversationId]: { ...history, isLoadingOlder: true },
          },
        }));

        try {
          const response = await apiClient.getMessages(conversationId, {
            page: history.nextPage,
            page_size: MESSAGE_PAGE_SIZE,
            order: 'latest',
          });
          const olderMessages = deserializeMessages(response.items ?? []);
          set((state: ChatState) => ({
            conversations: state.conversations.map((conversation) =>
              conversation.id === conversationId
                ? {
                    ...conversation,
                    messages: mergeMessages(conversation.messages, olderMessages),
                  }
                : conversation,
            ),
            messageHistory: {
              ...state.messageHistory,
              [conversationId]: {
                nextPage: history.nextPage + 1,
                hasMore: response.has_more,
                isLoadingOlder: false,
              },
            },
          }));
        } catch (error) {
          console.error('[ChatStore] Failed to load older messages:', error);
          set((state: ChatState) => ({
            messageHistory: {
              ...state.messageHistory,
              [conversationId]: { ...history, isLoadingOlder: false },
            },
          }));
        }
      },

      // Evict content from old messages to free memory.
      // Replaces content with a short preview and clears rawStreamContent + stream events.
      // The full content can be re-loaded from MongoDB via loadMessagesFromServer.
      evictOldMessageContent: (conversationId: string, messageIdsToEvict: string[]) => {
        if (messageIdsToEvict.length === 0) return;
        const evictSet = new Set(messageIdsToEvict);
        let evictedCount = 0;
        let freedChars = 0;

        set((state: ChatState) => ({
          conversations: state.conversations.map((c: Conversation) => {
            if (c.id !== conversationId) return c;
            return {
              ...c,
              messages: c.messages.map((msg: ChatMessage) => {
                if (!evictSet.has(msg.id)) return msg;
                // Keep a short preview for the collapsed banner, evict the rest
                const preview = msg.content.slice(0, 80);
                freedChars += (msg.content?.length || 0) + (msg.rawStreamContent?.length || 0);
                evictedCount++;
                return {
                  ...msg,
                  content: preview,
                  rawStreamContent: undefined,
                  streamEvents: undefined, // Clear events too — they're in MongoDB
                };
              }),
            };
          }),
        }));

        debugLog(`[ChatStore] Evicted content from ${evictedCount} messages (~${(freedChars / 1024).toFixed(0)}KB freed) for: ${conversationId.substring(0, 8)}`);
      },

      markConversationUnviewed: (conversationId: string) => {
        set((prev: ChatState) => {
          const newSet = new Set(prev.unviewedConversations);
          newSet.add(conversationId);
          return { unviewedConversations: newSet };
        });
      },

      clearConversationUnviewed: (conversationId: string) => {
        set((prev: ChatState) => {
          const newSet = new Set(prev.unviewedConversations);
          newSet.delete(conversationId);
          return { unviewedConversations: newSet };
        });
      },

      hasUnviewedMessages: (conversationId: string) => {
        return get().unviewedConversations.has(conversationId);
      },

      markConversationInputRequired: (conversationId: string) => {
        set((prev: ChatState) => {
          const newSet = new Set(prev.inputRequiredConversations);
          newSet.add(conversationId);
          return { inputRequiredConversations: newSet };
        });
      },

      clearConversationInputRequired: (conversationId: string) => {
        set((prev: ChatState) => {
          const newSet = new Set(prev.inputRequiredConversations);
          newSet.delete(conversationId);
          return { inputRequiredConversations: newSet };
        });
      },

      isConversationInputRequired: (conversationId: string) => {
        return get().inputRequiredConversations.has(conversationId);
      },
  });
}

const storeImplementation = createChatState();

/** Independent chat state for assistants with their own history lifecycle. */
export function createEphemeralChatStore() {
  return create<ChatState>()(createChatState(true));
}

export type ChatStore = ReturnType<typeof createEphemeralChatStore>;

/** Restore authorized helper history without changing the main chat store. */
export async function restorePlatformHelperConversation(store: ChatStore, id: string, signal?: AbortSignal) {
  const before = store.getState().conversations.find((item) => item.id === id);
  const response = await fetch(`/api/platform/helper/history/${encodeURIComponent(id)}`, { signal, cache: "no-store" });
  if (!response.ok) throw new Error("Could not open this helper conversation.");
  const saved: {
    _id: string;
    title: string;
    created_at: string;
    updated_at: string;
    messages: StoredMessage[];
  } = await response.json();
  signal?.throwIfAborted();
  store.setState((state) => {
    const current = state.conversations.find((item) => item.id === id);
    if (state.streamingConversations.has(id) || current !== before) return state;
    const conversation: Conversation = {
      id: saved._id,
      title: saved.title,
      createdAt: new Date(saved.created_at),
      updatedAt: new Date(saved.updated_at),
      messages: deserializeMessages(saved.messages),
      participants: buildParticipants("platform-helper"),
      streamEvents: [],
    };
    const others = state.conversations.filter((item) => item.id !== id);
    return { conversations: [conversation, ...others] };
  });
  store.getState().setActiveConversation(id);
}

// Export store with conditional persistence based on storage mode
export const useChatStore = shouldUseLocalStorage()
  ? // localStorage mode: Enable persistence
    create<ChatState>()(
      persist(storeImplementation, {
        name: "caipe-chat-history",
        storage: createJSONStorage(() => localStorage),
        partialize: (state) => ({
          conversations: state.conversations.map((conv) => ({
            ...conv,
            streamEvents: [], // Don't persist stream events (too large)
            messages: conv.messages.map((msg) => ({
              ...msg,
              streamEvents: undefined, // Don't persist per-message stream events
            })),
          })),
          activeConversationId: state.activeConversationId,
        }),
        onRehydrateStorage: () => (state) => {
          if (state) {
            state.conversations = state.conversations.map((conv) => ({
              ...conv,
              createdAt: new Date(conv.createdAt),
              updatedAt: new Date(conv.updatedAt),
              streamEvents: [],
              messages: conv.messages.map((msg, idx, allMsgs) => {
                // A different tab may own a non-final turn. Rehydration cannot
                // tell whether that tab is still running, so only an explicit
                // terminal status should show the interruption banner.
                // A later user turn proves a stale non-final answer completed.
                let healed = false;
                if (msg.role === 'assistant' && !msg.isFinal) {
                  const hasFollowUp = allMsgs.slice(idx + 1).some(m => m.role === 'user');
                  if (hasFollowUp) healed = true;
                }
                return {
                  ...msg,
                  timestamp: new Date(msg.timestamp),
                  streamEvents: undefined,
                  isFinal: healed ? true : msg.isFinal,
                  isInterrupted: !healed && msg.turnStatus === 'interrupted',
                };
              }),
            }));
          }
        },
      })
    )
  : // MongoDB mode: NO localStorage cache — MongoDB is the sole source of truth.
    // State lives in Zustand's in-memory store only (survives within a session via
    // React re-renders) and is loaded from / saved to MongoDB explicitly.
    // This eliminates the "two sources of truth" drift that caused stale content,
    // phantom "interrupted" banners, and merge conflicts between localStorage and MongoDB.
    create<ChatState>()(storeImplementation);

// ═══════════════════════════════════════════════════════════════
// DEBUG: Expose diagnostic helpers on window for debugging message persistence
// Run in browser console:   __caipeDebug.messages()        — local messages
//                           __caipeDebug.compare()         — local vs MongoDB diff
//                           __caipeDebug.mongo()           — raw MongoDB fetch
//                           __caipeDebug.localStorage()    — raw localStorage data
// ═══════════════════════════════════════════════════════════════
if (typeof window !== 'undefined') {
  if (isDebugLoggingEnabled()) {
    window.__caipeDebug = {
      /** Show local messages for the active conversation */
      messages: () => {
        const state = useChatStore.getState();
        const conv = state.conversations.find((c: Conversation) => c.id === state.activeConversationId);
        if (!conv) { console.log('No active conversation'); return; }
        console.log(`Conversation: ${conv.id} (${conv.title || 'untitled'})`);
        console.log(`Messages: ${conv.messages.length}`);
        console.table(conv.messages.map((m: ChatMessage) => ({
          id: m.id?.substring(0, 8),
          role: m.role,
          contentLen: m.content?.length || 0,
          contentPreview: (m.content || '').substring(0, 80),
          isFinal: m.isFinal,
          isInterrupted: m.isInterrupted,
          taskId: m.taskId?.substring(0, 8),
          turnId: m.turnId?.substring(0, 8),
          streamEvents: m.streamEvents?.length || 0,
        })));
        return conv.messages;
      },
      /** Fetch messages from MongoDB for the active conversation and compare */
      compare: async () => {
        const state = useChatStore.getState();
        const convId = state.activeConversationId;
        if (!convId) { console.log('No active conversation'); return; }
        const conv = state.conversations.find((c: Conversation) => c.id === convId);
        const localMsgs = conv?.messages || [];

        try {
          const res = await fetch(`/api/chat/conversations/${encodeURIComponent(convId)}/messages?pageSize=100`);
          const data = await res.json();
          const mongoMsgs = data.items || data.data || [];

          console.log(`\n=== COMPARISON for ${convId} ===`);
          console.log(`Local: ${localMsgs.length} messages | MongoDB: ${mongoMsgs.length} messages`);

          const maxLen = Math.max(localMsgs.length, mongoMsgs.length);
          const rows = [];
          for (let i = 0; i < maxLen; i++) {
            const local = localMsgs[i] as ChatMessage | undefined;
            const mongo = mongoMsgs[i] as StoredMessage | undefined;
            rows.push({
              '#': i,
              localId: local?.id?.substring(0, 8) || '—',
              mongoId: (mongo?.message_id || mongo?._id?.toString())?.substring(0, 8) || '—',
              role: local?.role || mongo?.role || '—',
              localContentLen: local?.content?.length || 0,
              mongoContentLen: mongo?.content?.length || 0,
              contentMatch: local && mongo ? (local.content?.length === mongo.content?.length ? '✅' : `❌ Δ${(local.content?.length || 0) - (mongo.content?.length || 0)}`) : '—',
              localIsFinal: local?.isFinal,
              mongoIsFinal: mongo?.metadata?.is_final,
              finalMatch: local && mongo ? (Boolean(local.isFinal) === Boolean(mongo.metadata?.is_final) ? '✅' : '❌') : '—',
              localInterrupted: local?.isInterrupted,
              mongoInterrupted: mongo?.metadata?.is_interrupted,
              localEvents: local?.streamEvents?.length || 0,
              mongoEvents: mongo?.stream_events?.length || 0,
            });
          }
          console.table(rows);
          return { local: localMsgs, mongo: mongoMsgs, rows };
        } catch (err) {
          console.error('Failed to fetch from MongoDB:', err);
        }
      },
      /** Fetch raw MongoDB messages for active conversation */
      mongo: async () => {
        const convId = useChatStore.getState().activeConversationId;
        if (!convId) { console.log('No active conversation'); return; }
        const res = await fetch(`/api/chat/conversations/${encodeURIComponent(convId)}/messages?pageSize=100`);
        const data = await res.json();
        const items = (data.items || data.data || []) as StoredMessage[];
        console.log(`MongoDB: ${items.length} messages for ${convId}`);
        console.table(items.map((message) => ({
          id: (message.message_id || message._id?.toString())?.substring(0, 8),
          role: message.role,
          contentLen: message.content?.length || 0,
          contentPreview: (message.content || '').substring(0, 80),
          is_final: message.metadata?.is_final,
          is_interrupted: message.metadata?.is_interrupted,
          task_id: message.metadata?.task_id?.substring(0, 8),
          events: message.stream_events?.length || 0,
        })));
        return items;
      },
      /** Show raw localStorage cache data */
      localStorage: () => {
        for (const key of ['caipe-chat-history', 'caipe-chat-history-mongodb-cache']) {
          const raw = window.localStorage.getItem(key);
          if (raw) {
            try {
              const parsed = JSON.parse(raw);
              const convs = (parsed?.state?.conversations || []) as DebugLocalConversation[];
              console.log(`\n=== ${key} ===`);
              console.log(`Conversations: ${convs.length}`);
              for (const conv of convs) {
                console.log(`  ${conv.id?.substring(0, 8)}: "${conv.title}" — ${conv.messages?.length || 0} messages`);
                if (conv.messages) {
                  console.table(conv.messages.map((message) => ({
                    id: message.id?.substring(0, 8),
                    role: message.role,
                    contentLen: message.content?.length || 0,
                    isFinal: message.isFinal,
                    isInterrupted: message.isInterrupted,
                  })));
                }
              }
            } catch { console.log(`${key}: parse error`); }
          } else {
            console.log(`${key}: not found`);
          }
        }
      },
      /** Show storage mode info */
      storageMode: () => {
        const mode = getStorageMode();
        console.log(`Storage mode: ${mode}`);
        if (mode === 'mongodb') {
          console.log('MongoDB is sole source of truth — no localStorage cache');
        } else {
          console.log('localStorage mode — data persisted in browser only');
        }
      },
    };
    console.log('[CAIPE] Debug helpers available: __caipeDebug.messages(), __caipeDebug.compare(), __caipeDebug.mongo(), __caipeDebug.localStorage(), __caipeDebug.storageMode()');
  }

  // ── ONE-TIME CLEANUP: Remove stale localStorage cache from MongoDB mode ──
  // Previous versions used localStorage as a cache in MongoDB mode under the key
  // "caipe-chat-history-mongodb-cache". This created two-source-of-truth bugs.
  // Clear it on startup so users don't accidentally load stale cached data.
  if (getStorageMode() === 'mongodb') {
    const staleKey = 'caipe-chat-history-mongodb-cache';
    if (window.localStorage.getItem(staleKey)) {
      debugLog(`[ChatStore] Removing stale localStorage cache: ${staleKey}`);
      window.localStorage.removeItem(staleKey);
    }
  }
}

// ═══════════════════════════════════════════════════════════════
// PERSISTENCE HARDENING: Save in-flight conversations on tab close / navigation
// ═══════════════════════════════════════════════════════════════
// Uses visibilitychange (recommended by Page Lifecycle API) as the primary handler,
// with beforeunload as a fallback. When the tab is hidden or the user navigates away,
// we save any conversations that were streaming to avoid data loss.
if (typeof window !== 'undefined') {
  const saveInflightConversations = () => {
    const state = useChatStore.getState();
    if (state.streamingConversations.size === 0) return;

    debugLog(`[ChatStore] Tab hidden/closing — saving ${state.streamingConversations.size} in-flight conversation(s)`);
    for (const [conversationId] of state.streamingConversations) {
      // Reset periodic save counter
      eventCountSinceLastSave.delete(conversationId);
      // Fire-and-forget save (browser may kill the page before completion,
      // but periodic saves during streaming provide a safety net)
      state.saveMessagesToServer(conversationId).catch((error) => {
        console.error(`[ChatStore] Save on unload failed for ${conversationId}:`, error);
      });
    }
  };

  // Primary: visibilitychange fires reliably on tab close, navigation, app switch.
  // Browsers give ~5s of execution time for this handler.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      saveInflightConversations();
    }
  });

  // Fallback: beforeunload for older browsers and explicit tab close.
  // Engine runs survive a subscriber disconnect. Warn only for streams whose
  // server has not confirmed refresh recovery, including legacy execution.
  window.addEventListener('beforeunload', (e: BeforeUnloadEvent) => {
    saveInflightConversations();

    const state = useChatStore.getState();
    const interruptedCount = [...state.streamingConversations.values()].filter(
      stream => !stream.streamAdapter?.canRecoverOnRefresh,
    ).length;
    if (interruptedCount > 0) {
      e.preventDefault();
      const msg =
        interruptedCount === 1
          ? 'You have 1 live chat receiving a response. Refreshing will interrupt it.'
          : `You have ${interruptedCount} live chats receiving responses. Refreshing will interrupt them.`;
      e.returnValue = msg;
    }
  });
}
