/**
 * @jest-environment jsdom
 */
/**
 * Unit tests for chat-store.ts — MongoDB sync features
 *
 * Covers:
 * - loadMessagesFromServer: loads from MongoDB, when NOT streaming replaces local state entirely
 * - loadConversationsFromServer: server conversations replace local; messages start empty (filled by loadMessagesFromServer)
 * - setConversationStreaming: marks unviewed when streaming completes (no longer triggers saves)
 * - createConversation: creates on server in MongoDB mode
 * - deleteConversation: deletes on server in MongoDB mode
 */

// ============================================================================
// Mocks — must be before imports
// ============================================================================

// Use global to avoid TDZ issues with jest.mock factories
(global as unknown).__mockStorageMode = 'mongodb';

jest.mock('@/lib/api-client', () => ({
  apiClient: {
    addMessage: jest.fn().mockResolvedValue({}),
    getMessages: jest.fn().mockResolvedValue({ items: [], total: 0 }),
    getConversation: jest.fn(),
    getConversations: jest.fn().mockResolvedValue({ items: [], total: 0, page: 1, page_size: 100, has_more: false }),
    createConversation: jest.fn().mockResolvedValue({ conversation: { _id: 'server-generated-id' }, created: true }),
    deleteConversation: jest.fn().mockResolvedValue({ deleted: true }),
    updateConversation: jest.fn().mockResolvedValue({}),
    rewindConversation: jest.fn().mockResolvedValue({}),
  },
}));

jest.mock('@/lib/storage-config', () => ({
  getStorageMode: () => (global as unknown).__mockStorageMode,
  shouldUseLocalStorage: () => (global as unknown).__mockStorageMode === 'localStorage',
}));

jest.mock('@/lib/utils', () => ({
  generateId: () => `test-id-${Math.random().toString(36).slice(2, 9)}`,
  cn: (...args: unknown[]) => args.filter(Boolean).join(' '),
}));

// ============================================================================
// Imports — after mocks
// ============================================================================

import { ReadableStream } from "node:stream/web";
import { createEphemeralChatStore, getLastActiveConversationId, resolveChatNavigationPath, useChatStore } from '../chat-store';
import { apiClient } from '@/lib/api-client';
import { createStreamEvent } from '@/lib/streaming/types';
import type { Conversation, ChatMessage } from '@/types/a2a';
import type { StreamAdapter } from '@/lib/streaming/adapter';
import { AGUIStreamAdapter } from '@/lib/streaming/clients/browser-agui-consumer';

// Get typed mock references
const mockApiClient = apiClient as jest.Mocked<typeof apiClient>;

// ============================================================================
// Helpers
// ============================================================================

function makeConversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: `conv-${Math.random().toString(36).slice(2, 9)}`,
    title: 'Test Conversation',
    createdAt: new Date(),
    updatedAt: new Date(),
    messages: [],
    streamEvents: [],
    ...overrides,
  };
}

function makeMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: `msg-${Math.random().toString(36).slice(2, 9)}`,
    role: 'user',
    content: 'Hello',
    timestamp: new Date(),
    ...overrides,
  };
}

function resetStore() {
  useChatStore.setState({
    conversations: [],
    activeConversationId: null,
    isStreaming: false,
    streamingConversations: new Map(),
    pendingMessage: null,
    contextUsageByConversation: {},
    conversationFilter: 'all',
    conversationPage: 0,
    conversationHasMore: false,
    isLoadingMoreConversations: false,
    messageHistory: {},
    unviewedConversations: new Set(),
    inputRequiredConversations: new Set(),
  });
}

// ============================================================================
// Tests
// ============================================================================

describe('chat-store', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    window.localStorage.clear();
    (global as unknown).__mockStorageMode = 'mongodb';
    resetStore();
  });

  it('keeps replay subscriptions read-only through periodic save, cancellation, and completion', async () => {
    const conv = makeConversation({ messages: [makeMessage({ role: 'assistant' })] });
    const cancelStream = jest.fn();
    useChatStore.setState({ conversations: [conv], activeConversationId: conv.id });
    useChatStore.getState().setConversationStreaming(conv.id, { conversationId: conv.id, messageId: conv.messages[0].id,
      client: { abort: jest.fn() }, streamAdapter: { cancelStream } as unknown as import('@/lib/streaming').StreamAdapter,
      readOnly: true });
    await useChatStore.getState().saveMessagesToServer(conv.id);
    useChatStore.getState().cancelConversationRequest(conv.id);
    expect(cancelStream).not.toHaveBeenCalled();
    expect(useChatStore.getState().isConversationStreaming(conv.id)).toBe(true);
    useChatStore.getState().setConversationStreaming(conv.id, null);
    await jest.runAllTimersAsync();
    expect(mockApiClient.addMessage).not.toHaveBeenCalled();
  });

  it.each(['shared_readonly', 'admin_audit'] as const)('never persists a %s transcript from a viewer browser', async accessLevel => {
    const conv = makeConversation({ accessLevel, messages: [makeMessage()] });
    useChatStore.setState({ conversations: [conv] });
    await useChatStore.getState().saveMessagesToServer(conv.id);
    expect(mockApiClient.addMessage).not.toHaveBeenCalled();
  });

  it('persists the final answer after an owner reconnects to their Engine run', async () => {
    const conv = makeConversation({ accessLevel: 'owner', messages: [makeMessage({ role: 'assistant', isFinal: true })] });
    useChatStore.setState({ conversations: [conv], activeConversationId: conv.id });
    useChatStore.getState().setConversationStreaming(conv.id, { conversationId: conv.id, messageId: conv.messages[0].id,
      client: { abort: jest.fn() }, readOnly: false });
    useChatStore.getState().setConversationStreaming(conv.id, null);
    await jest.runAllTimersAsync();
    expect(mockApiClient.addMessage).toHaveBeenCalledWith(conv.id, expect.objectContaining({
      role: 'assistant', metadata: expect.objectContaining({ is_final: true }),
    }));
  });

  it.each([false, true])('reconciles a view-only replay with its persisted reply without duplicates (final=%s)', async isFinal => {
    const id = `replay-merge-${isFinal}`;
    const conv = makeConversation({ id, messages: [
      makeMessage({ id: 'prompt-one', role: 'user', turnId: 'shared-turn' }),
      makeMessage({ id: 'prompt-two', role: 'user', turnId: 'shared-turn' }),
      makeMessage({ id: 'local-replay', role: 'assistant', turnId: 'shared-turn', content: 'Complete live answer', isFinal: true, isReadOnlyReplay: true }),
    ] });
    useChatStore.setState({ conversations: [conv] });
    mockApiClient.getMessages.mockResolvedValue({ items: [{
      message_id: 'persisted-answer', conversation_id: id, role: 'assistant',
      content: isFinal ? 'Saved final answer' : 'Stale partial', created_at: '2026-09-01T00:00:00Z',
      metadata: { turn_id: 'shared-turn', is_final: isFinal },
    }], total: 1 });
    await useChatStore.getState().loadMessagesFromServer(id, { force: true });
    await useChatStore.getState().loadMessagesFromServer(id, { force: true });
    const messages = useChatStore.getState().conversations[0].messages;
    expect(messages.filter(m => m.role === 'user')).toHaveLength(2);
    expect(messages.filter(m => m.role === 'assistant')).toEqual([expect.objectContaining({
      id: 'persisted-answer', content: isFinal ? 'Saved final answer' : 'Complete live answer', isFinal: true,
    })]);
    expect(messages.find(m => m.id === 'persisted-answer')?.isReadOnlyReplay).toBe(isFinal ? undefined : true);
  });

  it('does not persist a completed view-only replay after its subscription ends', async () => {
    const conv = makeConversation({ messages: [
      makeMessage({ role: 'user', turnId: 'shared-turn' }),
      makeMessage({ role: 'assistant', turnId: 'shared-turn', isFinal: true, isReadOnlyReplay: true }),
    ] });
    useChatStore.setState({ conversations: [conv] });
    await useChatStore.getState().saveMessagesToServer(conv.id);
    expect(mockApiClient.addMessage).not.toHaveBeenCalled();
  });

  it('preserves an explicit title when the first user message arrives', async () => {
    const id = await useChatStore.getState().createConversation('example-agent', { title: 'Example assistant' });
    useChatStore.getState().addMessage(id, { role: 'user', content: 'First question' });
    expect(useChatStore.getState().conversations.find(c => c.id === id)?.title).toBe('Example assistant');
  });
  it('clears selection and external activity when deleting without auto-selection', async () => {
    const c = makeConversation();
    useChatStore.setState({ conversations: [c], activeConversationId: c.id });
    useChatStore.getState().setExternalActivity(c.id, { agentId: 'example-agent', state: 'running' });
    await useChatStore.getState().deleteConversation(c.id, { selectNext: false });
    expect(useChatStore.getState().activeConversationId).toBeNull();
    expect(useChatStore.getState().externalActivity).toEqual({});
    useChatStore.getState().setExternalActivity(c.id, { agentId: 'example-agent', state: 'running' });
    expect(useChatStore.getState().externalActivity).toEqual({});
  });

  describe('truncateConversationFromMessage', () => {
    it('removes the selected message and every later message', () => {
      const conversation = makeConversation({
        id: 'rewind-conversation',
        streamEvents: [{ id: 'event-1' } as never],
        messages: [
          makeMessage({ id: 'user-1', turnId: 'turn-1' }),
          makeMessage({ id: 'assistant-1', role: 'assistant', turnId: 'turn-1' }),
          makeMessage({ id: 'user-2', turnId: 'turn-2' }),
          makeMessage({ id: 'assistant-2', role: 'assistant', turnId: 'turn-2' }),
        ],
      });
      useChatStore.setState({ conversations: [conversation] });

      useChatStore.getState().truncateConversationFromMessage(
        'rewind-conversation',
        'user-2',
      );

      const updated = useChatStore.getState().conversations[0];
      expect(updated.messages.map((message) => message.id)).toEqual([
        'user-1',
        'assistant-1',
      ]);
      expect(updated.streamEvents).toEqual([]);
    });

    it('leaves the conversation unchanged when the message is missing', () => {
      const conversation = makeConversation({
        id: 'rewind-missing',
        messages: [makeMessage({ id: 'user-1' })],
      });
      useChatStore.setState({ conversations: [conversation] });

      useChatStore.getState().truncateConversationFromMessage(
        'rewind-missing',
        'unknown',
      );

      expect(useChatStore.getState().conversations[0]).toBe(conversation);
    });
  });

  afterEach(() => {
    jest.useRealTimers();
    window.localStorage.clear();
  });

  describe('browser refresh', () => {
    it.each([
      ['no active streams', [], false],
      ['admitted Engine runs', [true, true], false],
      ['legacy or unconfirmed runs', [undefined], true],
      ['requests awaiting admission', [false], true],
      ['mixed Engine and legacy runs', [true, undefined], true],
    ] as const)('%s', (_name, recoveryStates, warns) => {
      const originalSave = useChatStore.getState().saveMessagesToServer;
      const save = jest.fn().mockResolvedValue(undefined);
      useChatStore.setState({
        saveMessagesToServer: save,
        streamingConversations: new Map(recoveryStates.map((canRecoverOnRefresh, index) => {
          const conversationId = `example-${index}`;
          return [conversationId, {
            conversationId, messageId: `message-${index}`, client: { abort: jest.fn() },
            streamAdapter: canRecoverOnRefresh === undefined ? undefined : {
              canRecoverOnRefresh, streamMessage: jest.fn(), resumeStream: jest.fn(),
              recoverRun: jest.fn(), cancelStream: jest.fn(), abort: jest.fn(),
            },
          }];
        })),
      });
      try {
        const event = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(warns);
        expect(save).toHaveBeenCalledTimes(recoveryStates.length);
      } finally {
        useChatStore.setState({ saveMessagesToServer: originalSave, streamingConversations: new Map() });
      }
    });
  });

  describe('context usage', () => {
    const usage = {
      used_tokens: 71_000,
      compaction_threshold: 100_000,
      remaining_tokens: 29_000,
      remaining_percent: 29,
    };

    it('keeps usage in memory when turn stream events are cleared', () => {
      const conv = makeConversation({ id: 'usage-conv' });
      useChatStore.setState({ conversations: [conv] });

      useChatStore.getState().setContextUsage('usage-conv',usage);

      expect(useChatStore.getState().contextUsageByConversation['usage-conv']).toEqual(usage);
      expect(useChatStore.getState().conversations[0].streamEvents).toEqual([]);

      useChatStore.getState().clearStreamEvents('usage-conv');
      expect(useChatStore.getState().contextUsageByConversation['usage-conv']).toEqual(usage);
    });

    it('excludes context usage events from MongoDB persistence', async () => {
      const contextEvent = createStreamEvent('context_usage',usage);
      const conv = makeConversation({
        id: 'usage-persistence-conv',
        messages: [makeMessage({ id: 'assistant-msg',role: 'assistant',isFinal: true })],
        streamEvents: [contextEvent],
      });
      useChatStore.setState({ conversations: [conv] });

      await useChatStore.getState().saveMessagesToServer('usage-persistence-conv');

      expect(mockApiClient.addMessage).toHaveBeenCalledWith(
        'usage-persistence-conv',
        expect.objectContaining({ stream_events: undefined }),
      );
    });
  });

  it('does not rewrite conversation state when sharing metadata is unchanged', () => {
    const sharing = {
      is_public: false,
      shared_with: ['recipient@example.com'],
      shared_with_teams: ['platform'],
      team_permissions: { platform: 'view' as const },
      share_link_enabled: false,
    };
    const conversation = makeConversation({ sharing });
    useChatStore.setState({ conversations: [conversation] });
    const before = useChatStore.getState();

    before.updateConversationSharing(conversation.id, {
      ...sharing,
      shared_with: [...sharing.shared_with],
      shared_with_teams: [...sharing.shared_with_teams],
      team_permissions: { ...sharing.team_permissions },
    });

    expect(useChatStore.getState()).toBe(before);
    expect(useChatStore.getState().conversations[0]).toBe(conversation);
  });


  // --------------------------------------------------------------------------
  // last active conversation pointer
  // --------------------------------------------------------------------------

  describe('last active conversation pointer', () => {
    it('persists only the last active conversation id in MongoDB mode', () => {
      useChatStore.getState().setActiveConversation('conv-last');

      expect(getLastActiveConversationId()).toBe('conv-last');
      expect(window.localStorage.getItem('caipe-chat-history')).toBeNull();
    });

    it('clears the last active conversation id when conversations are cleared', () => {
      useChatStore.getState().setActiveConversation('conv-last');

      useChatStore.getState().clearAllConversations();

      expect(getLastActiveConversationId()).toBeNull();
    });
  });

  describe('resolveChatNavigationPath', () => {
    it('returns the persisted last-active id before the conversation list hydrates', () => {
      window.localStorage.setItem('caipe-chat-last-active-conversation', 'conv-persisted');

      expect(
        resolveChatNavigationPath({
          conversations: [],
          activeConversationId: null,
        }),
      ).toBe('/chat/conv-persisted');
    });

    it('prefers the active conversation when it is still in the list', () => {
      const conv = makeConversation({ id: 'conv-active' });
      useChatStore.setState({
        conversations: [conv],
        activeConversationId: 'conv-active',
      });

      expect(
        resolveChatNavigationPath({
          conversations: [conv],
          activeConversationId: 'conv-active',
        }),
      ).toBe('/chat/conv-active');
    });
  });

  // --------------------------------------------------------------------------
  // loadMessagesFromServer
  // --------------------------------------------------------------------------

  describe('loadMessagesFromServer', () => {
    it('does not call a non-final response interrupted while another view may still be streaming it', async () => {
      const conversation = makeConversation({ id: 'active-elsewhere' });
      useChatStore.setState({ conversations: [conversation] });
      mockApiClient.getMessages.mockResolvedValue({
        items: [{
          _id: 'pending-message', message_id: 'pending-message', conversation_id: conversation.id,
          role: 'assistant', content: 'Partial response', created_at: '2026-01-01T00:00:00Z',
          metadata: { is_final: false },
        }],
        total: 1,
      });

      await useChatStore.getState().loadMessagesFromServer(conversation.id);

      expect(useChatStore.getState().conversations[0].messages[0]).toEqual(
        expect.objectContaining({ isFinal: false, isInterrupted: false }),
      );
    });

    it.each([
      { metadata: { is_final: true, is_interrupted: true }, reason: 'explicit interruption flag' },
      { metadata: { is_final: true, turn_status: 'interrupted' }, reason: 'terminal turn status' },
    ])('shows an interruption only for a confirmed $reason', async ({ metadata, reason }) => {
      const conversation = makeConversation({ id: `interrupted-${reason}` });
      useChatStore.setState({ conversations: [conversation] });
      mockApiClient.getMessages.mockResolvedValue({
        items: [{
          _id: 'interrupted-message', message_id: 'interrupted-message', conversation_id: conversation.id,
          role: 'assistant', content: 'Partial response', created_at: '2026-01-01T00:00:00Z',
          metadata,
        }],
        total: 1,
      });

      await useChatStore.getState().loadMessagesFromServer(conversation.id);

      expect(useChatStore.getState().conversations[0].messages[0].isInterrupted).toBe(true);
    });

    it('loads messages from MongoDB and updates store', async () => {
      const conv = makeConversation({ id: 'load-test-1' });
      useChatStore.setState({ conversations: [conv] });

      const serverMessages = [
        {
          _id: 'mongo-1',
          message_id: 'msg-1',
          conversation_id: 'load-test-1',
          role: 'user',
          content: 'List apps',
          created_at: '2025-01-01T00:00:00Z',
          metadata: { turn_id: 'turn-1' },
        },
        {
          _id: 'mongo-2',
          message_id: 'msg-2',
          conversation_id: 'load-test-1',
          role: 'assistant',
          content: 'Here are 5 apps...',
          created_at: '2025-01-01T00:00:01Z',
          metadata: { turn_id: 'turn-1', is_final: true },
        },
      ];

      mockApiClient.getMessages.mockResolvedValue({
        items: serverMessages,
        total: 2,
        page: 1,
        page_size: 100,
        has_more: false,
      });

      await useChatStore.getState().loadMessagesFromServer('load-test-1');

      const updatedConv = useChatStore.getState().conversations.find(c => c.id === 'load-test-1');
      expect(updatedConv).toBeDefined();
      expect(updatedConv!.messages).toHaveLength(2);

      // Verify user message
      expect(updatedConv!.messages[0].id).toBe('msg-1');
      expect(updatedConv!.messages[0].role).toBe('user');
      expect(updatedConv!.messages[0].content).toBe('List apps');

      // Verify assistant message
      expect(updatedConv!.messages[1].id).toBe('msg-2');
      expect(updatedConv!.messages[1].content).toBe('Here are 5 apps...');
      expect(updatedConv!.messages[1].isFinal).toBe(true);
    });

    it('still loads from server even when local messages exist (for cross-device sync)', async () => {
      const conv = makeConversation({ id: 'has-local' });
      conv.messages = [makeMessage({ id: 'existing-msg', content: 'Already here' })];
      useChatStore.setState({ conversations: [conv] });

      // Server may have new messages from another device
      mockApiClient.getMessages.mockResolvedValue({
        items: [
          {
            _id: 'mongo-1', message_id: 'existing-msg', conversation_id: 'has-local',
            role: 'user', content: 'Already here', created_at: '2026-01-01T00:00:00Z',
            metadata: { turn_id: 'turn-1' },
          },
        ],
        total: 1,
      });

      await useChatStore.getState().loadMessagesFromServer('has-local');

      // Should still call API for cross-device sync
      expect(mockApiClient.getMessages).toHaveBeenCalled();
    });

    it('loads messages from MongoDB when local messages exist (cross-device sync)', async () => {
      // This simulates what happens after a page refresh or on a different device:
      // localStorage cache has message stubs (content, role, etc.).
      // We need to reload from MongoDB to restore full data.
      const conv = makeConversation({ id: 'stubs-no-events' });
      conv.messages = [
        makeMessage({ id: 'user-msg', role: 'user', content: 'List my apps' }),
        makeMessage({ id: 'asst-msg', role: 'assistant', content: 'Here are 5 apps...' }),
      ];
      useChatStore.setState({ conversations: [conv] });

      const serverMessages = [
        {
          _id: 'mongo-user',
          message_id: 'user-msg',
          conversation_id: 'stubs-no-events',
          role: 'user',
          content: 'List my apps',
          created_at: '2026-01-01T00:00:00Z',
          metadata: { turn_id: 'turn-1' },
        },
        {
          _id: 'mongo-asst',
          message_id: 'asst-msg',
          conversation_id: 'stubs-no-events',
          role: 'assistant',
          content: 'Here are 5 apps...',
          created_at: '2026-01-01T00:00:01Z',
          metadata: { turn_id: 'turn-1', is_final: true },
        },
      ];

      mockApiClient.getMessages.mockResolvedValue({
        items: serverMessages,
        total: 2,
        page: 1,
        page_size: 100,
        has_more: false,
      });

      await useChatStore.getState().loadMessagesFromServer('stubs-no-events');

      // API should have been called
      expect(mockApiClient.getMessages).toHaveBeenCalledWith('stubs-no-events', {
        page: 1,
        page_size: 10,
        order: 'latest',
      });

      const updatedConv = useChatStore.getState().conversations.find(c => c.id === 'stubs-no-events');
      expect(updatedConv).toBeDefined();

      // Messages should be present from MongoDB
      expect(updatedConv!.messages).toHaveLength(2);
      expect(updatedConv!.messages[0].content).toBe('List my apps');
      expect(updatedConv!.messages[1].content).toBe('Here are 5 apps...');
    });

    it('replaces local state entirely when loading from MongoDB (no merge, feedback lost)', async () => {
      // When NOT streaming, MongoDB data REPLACES local state entirely.
      // Local-only state like feedback is not preserved.
      const conv = makeConversation({ id: 'replace-feedback' });
      conv.messages = [
        makeMessage({
          id: 'msg-with-feedback',
          role: 'assistant',
          content: 'Great answer',
          feedback: { type: 'like', submitted: true }, // Local feedback — will be lost
        }),
      ];
      useChatStore.setState({ conversations: [conv] });

      mockApiClient.getMessages.mockResolvedValue({
        items: [
          {
            _id: 'mongo-fb',
            message_id: 'msg-with-feedback',
            conversation_id: 'replace-feedback',
            role: 'assistant',
            content: 'Great answer',
            created_at: '2026-01-01T00:00:00Z',
            metadata: { turn_id: 'turn-1', is_final: true },
          },
        ],
        total: 1,
      });

      await useChatStore.getState().loadMessagesFromServer('replace-feedback');

      const updatedConv = useChatStore.getState().conversations.find(c => c.id === 'replace-feedback');

      // MongoDB messages replace local state
      expect(updatedConv!.messages).toHaveLength(1);

      // Local feedback is NOT preserved — server data replaces local entirely
      // (Server response has no feedback field, so it's undefined)
      expect(updatedConv!.messages[0].feedback).toBeUndefined();
    });

    it('still loads from server when conversation has local messages (for cross-device sync)', async () => {
      const conv = makeConversation({ id: 'has-conv-events' });
      conv.messages = [makeMessage({ id: 'msg-1', content: 'Has content' })];
      useChatStore.setState({ conversations: [conv] });

      mockApiClient.getMessages.mockResolvedValue({
        items: [
          {
            _id: 'mongo-1', message_id: 'msg-1', conversation_id: 'has-conv-events',
            role: 'user', content: 'Has content', created_at: '2026-01-01T00:00:00Z',
            metadata: { turn_id: 'turn-1' },
          },
        ],
        total: 1,
      });

      await useChatStore.getState().loadMessagesFromServer('has-conv-events');

      // Should call API for cross-device sync
      expect(mockApiClient.getMessages).toHaveBeenCalled();
    });

    it('skips immediate re-calls within cooldown but force bypasses it', async () => {
      const conv = makeConversation({ id: 'reload-test' });
      useChatStore.setState({ conversations: [conv] });

      mockApiClient.getMessages.mockResolvedValue({ items: [], total: 0 });

      // First call
      await useChatStore.getState().loadMessagesFromServer('reload-test');
      expect(mockApiClient.getMessages).toHaveBeenCalledTimes(1);

      // Immediate second call — skipped due to cooldown
      mockApiClient.getMessages.mockClear();
      await useChatStore.getState().loadMessagesFromServer('reload-test');
      expect(mockApiClient.getMessages).not.toHaveBeenCalled();

      // Force bypass — should call API
      mockApiClient.getMessages.mockClear();
      mockApiClient.getMessages.mockResolvedValue({ items: [], total: 0 });
      await useChatStore.getState().loadMessagesFromServer('reload-test', { force: true });
      expect(mockApiClient.getMessages).toHaveBeenCalledTimes(1);
    });

    it('skips loading in localStorage mode', async () => {
      (global as unknown).__mockStorageMode = 'localStorage';

      const conv = makeConversation({ id: 'ls-load' });
      useChatStore.setState({ conversations: [conv] });

      await useChatStore.getState().loadMessagesFromServer('ls-load');
      expect(mockApiClient.getMessages).not.toHaveBeenCalled();
    });

    it('handles empty response gracefully', async () => {
      const conv = makeConversation({ id: 'empty-load' });
      useChatStore.setState({ conversations: [conv] });

      mockApiClient.getMessages.mockResolvedValue({ items: [], total: 0 });

      await useChatStore.getState().loadMessagesFromServer('empty-load');

      const updatedConv = useChatStore.getState().conversations.find(c => c.id === 'empty-load');
      expect(updatedConv!.messages).toHaveLength(0);
    });

    it('handles 401 error gracefully without throwing', async () => {
      const conv = makeConversation({ id: 'auth-error-load' });
      useChatStore.setState({ conversations: [conv] });

      mockApiClient.getMessages.mockRejectedValue(new Error('Unauthorized'));

      // Should not throw
      await expect(
        useChatStore.getState().loadMessagesFromServer('auth-error-load')
      ).resolves.toBeUndefined();
    });

    it('handles 404 error gracefully without throwing', async () => {
      const conv = makeConversation({ id: 'notfound-load' });
      useChatStore.setState({ conversations: [conv] });

      mockApiClient.getMessages.mockRejectedValue(new Error('not found'));

      await expect(
        useChatStore.getState().loadMessagesFromServer('notfound-load')
      ).resolves.toBeUndefined();
    });

    it('uses message_id when available, falls back to _id', async () => {
      const conv = makeConversation({ id: 'id-fallback' });
      useChatStore.setState({ conversations: [conv] });

      mockApiClient.getMessages.mockResolvedValue({
        items: [
          {
            _id: 'mongo-id-only',
            conversation_id: 'id-fallback',
            role: 'user',
            content: 'No message_id',
            created_at: '2025-01-01T00:00:00Z',
            metadata: { turn_id: 'turn-1' },
            // No message_id field
          },
        ],
        total: 1,
      });

      await useChatStore.getState().loadMessagesFromServer('id-fallback');

      const updatedConv = useChatStore.getState().conversations.find(c => c.id === 'id-fallback');
      expect(updatedConv!.messages[0].id).toBe('mongo-id-only');
    });

    it('converts feedback rating correctly', async () => {
      const conv = makeConversation({ id: 'feedback-test' });
      useChatStore.setState({ conversations: [conv] });

      mockApiClient.getMessages.mockResolvedValue({
        items: [
          {
            _id: 'fb-msg',
            message_id: 'fb-1',
            conversation_id: 'feedback-test',
            role: 'assistant',
            content: 'Good answer',
            created_at: '2025-01-01T00:00:00Z',
            metadata: { turn_id: 'turn-1' },
            feedback: { rating: 'positive', comment: 'Great!', submitted_at: new Date() },
          },
        ],
        total: 1,
      });

      await useChatStore.getState().loadMessagesFromServer('feedback-test');

      const msg = useChatStore.getState().conversations.find(c => c.id === 'feedback-test')!.messages[0];
      expect(msg.feedback).toEqual({ type: 'like', submitted: true });
    });

    it('appends follow-up messages from server that do not exist locally (cross-device sync)', async () => {
      // Simulate: Device A has 2 messages (turn 1). User sends follow-up on Device B,
      // which creates 2 more messages (turn 2) in MongoDB. When Device A loads from
      // server, it should merge the new messages into its local state.
      const conv = makeConversation({ id: 'follow-up-sync' });
      conv.messages = [
        makeMessage({ id: 'msg-turn1-user', role: 'user', content: 'List my apps' }),
        makeMessage({ id: 'msg-turn1-asst', role: 'assistant', content: 'Here are 5 apps...' }),
      ];
      useChatStore.setState({ conversations: [conv] });

      // Server has 4 messages: 2 from turn 1 + 2 from turn 2 (sent from another device)
      const serverMessages = [
        {
          _id: 'mongo-1', message_id: 'msg-turn1-user', conversation_id: 'follow-up-sync',
          role: 'user', content: 'List my apps', created_at: '2026-02-01T00:00:00Z',
          metadata: { turn_id: 'turn-1' },
        },
        {
          _id: 'mongo-2', message_id: 'msg-turn1-asst', conversation_id: 'follow-up-sync',
          role: 'assistant', content: 'Here are 5 apps...', created_at: '2026-02-01T00:00:01Z',
          metadata: { turn_id: 'turn-1', is_final: true },
        },
        {
          _id: 'mongo-3', message_id: 'msg-turn2-user', conversation_id: 'follow-up-sync',
          role: 'user', content: 'Show details for app-1', created_at: '2026-02-01T00:01:00Z',
          metadata: { turn_id: 'turn-2' },
        },
        {
          _id: 'mongo-4', message_id: 'msg-turn2-asst', conversation_id: 'follow-up-sync',
          role: 'assistant', content: 'App-1 is healthy and synced.', created_at: '2026-02-01T00:01:01Z',
          metadata: { turn_id: 'turn-2', is_final: true },
        },
      ];

      mockApiClient.getMessages.mockResolvedValue({
        items: serverMessages, total: 4, page: 1, page_size: 100, has_more: false,
      });

      await useChatStore.getState().loadMessagesFromServer('follow-up-sync');

      const updatedConv = useChatStore.getState().conversations.find(c => c.id === 'follow-up-sync');
      expect(updatedConv).toBeDefined();

      // Should now have all 4 messages (2 local + 2 new from server)
      expect(updatedConv!.messages).toHaveLength(4);
      expect(updatedConv!.messages[0].id).toBe('msg-turn1-user');
      expect(updatedConv!.messages[1].id).toBe('msg-turn1-asst');
      expect(updatedConv!.messages[2].id).toBe('msg-turn2-user');
      expect(updatedConv!.messages[2].content).toBe('Show details for app-1');
      expect(updatedConv!.messages[3].id).toBe('msg-turn2-asst');
      expect(updatedConv!.messages[3].content).toBe('App-1 is healthy and synced.');
    });

    it('handles conversation with only user messages (no assistant) gracefully', async () => {
      const conv = makeConversation({ id: 'user-only' });
      useChatStore.setState({ conversations: [conv] });

      mockApiClient.getMessages.mockResolvedValue({
        items: [
          {
            _id: 'mongo-1', message_id: 'msg-user', conversation_id: 'user-only',
            role: 'user', content: 'Hello', created_at: '2026-02-01T00:00:00Z',
            metadata: { turn_id: 'turn-1' },
          },
        ],
        total: 1,
      });

      await useChatStore.getState().loadMessagesFromServer('user-only');

      const updatedConv = useChatStore.getState().conversations.find(c => c.id === 'user-only');
      expect(updatedConv!.messages).toHaveLength(1);
    });

    it('prevents concurrent loads for the same conversation', async () => {
      const conv = makeConversation({ id: 'concurrent-test' });
      useChatStore.setState({ conversations: [conv] });

      // Use a deferred promise so we can control when the API call resolves
      let resolveApi!: (value: unknown) => void;
      const apiPromise = new Promise(resolve => { resolveApi = resolve; });
      mockApiClient.getMessages.mockReturnValue(apiPromise);

      // Fire two loads simultaneously (second should be skipped while first is in-flight)
      const promise1 = useChatStore.getState().loadMessagesFromServer('concurrent-test');
      const promise2 = useChatStore.getState().loadMessagesFromServer('concurrent-test');

      // Resolve the API call
      resolveApi({ items: [], total: 0 });

      await Promise.all([promise1, promise2]);

      // Only one API call should have been made (second was skipped)
      expect(mockApiClient.getMessages).toHaveBeenCalledTimes(1);
    });

    it('skips reload within cooldown window but allows force reload', async () => {
      const conv = makeConversation({ id: 'cooldown-test' });
      useChatStore.setState({ conversations: [conv] });

      mockApiClient.getMessages.mockResolvedValue({ items: [], total: 0 });

      // First call — succeeds
      await useChatStore.getState().loadMessagesFromServer('cooldown-test');
      expect(mockApiClient.getMessages).toHaveBeenCalledTimes(1);

      // Second call immediately — should be skipped (within cooldown)
      mockApiClient.getMessages.mockClear();
      await useChatStore.getState().loadMessagesFromServer('cooldown-test');
      expect(mockApiClient.getMessages).not.toHaveBeenCalled();

      // Force call — should bypass cooldown
      mockApiClient.getMessages.mockClear();
      mockApiClient.getMessages.mockResolvedValue({ items: [], total: 0 });
      await useChatStore.getState().loadMessagesFromServer('cooldown-test', { force: true });
      expect(mockApiClient.getMessages).toHaveBeenCalledTimes(1);
    });

    it('replaces local messages entirely with MongoDB data (feedback not preserved)', async () => {
      // When NOT streaming, MongoDB data REPLACES local state entirely.
      // Local feedback on existing messages is lost — server is source of truth.
      const conv = makeConversation({ id: 'feedback-replace-sync' });
      conv.messages = [
        makeMessage({ id: 'msg-user-1', role: 'user', content: 'List apps' }),
        makeMessage({
          id: 'msg-asst-1', role: 'assistant', content: 'Here are apps...',
          feedback: { type: 'like', submitted: true }, // Local feedback — will be lost
        }),
      ];
      useChatStore.setState({ conversations: [conv] });

      mockApiClient.getMessages.mockResolvedValue({
        items: [
          {
            _id: 'mongo-1', message_id: 'msg-user-1', conversation_id: 'feedback-replace-sync',
            role: 'user', content: 'List apps', created_at: '2026-02-01T00:00:00Z',
            metadata: { turn_id: 'turn-1' },
          },
          {
            _id: 'mongo-2', message_id: 'msg-asst-1', conversation_id: 'feedback-replace-sync',
            role: 'assistant', content: 'Here are apps...', created_at: '2026-02-01T00:00:01Z',
            metadata: { turn_id: 'turn-1', is_final: true },
          },
          {
            _id: 'mongo-3', message_id: 'msg-user-2', conversation_id: 'feedback-replace-sync',
            role: 'user', content: 'Follow up', created_at: '2026-02-01T00:01:00Z',
            metadata: { turn_id: 'turn-2' },
          },
          {
            _id: 'mongo-4', message_id: 'msg-asst-2', conversation_id: 'feedback-replace-sync',
            role: 'assistant', content: 'Follow up response', created_at: '2026-02-01T00:01:01Z',
            metadata: { turn_id: 'turn-2', is_final: true },
          },
        ],
        total: 4,
      });

      await useChatStore.getState().loadMessagesFromServer('feedback-replace-sync');

      const updatedConv = useChatStore.getState().conversations.find(c => c.id === 'feedback-replace-sync');
      expect(updatedConv!.messages).toHaveLength(4);

      // Messages are replaced entirely — local feedback is NOT preserved
      // (Server response has no feedback on msg-asst-1, so it's undefined)
      expect(updatedConv!.messages[1].feedback).toBeUndefined();

      // All 4 messages come from server (replacement, not merge)
      expect(updatedConv!.messages[2].content).toBe('Follow up');
      expect(updatedConv!.messages[3].content).toBe('Follow up response');
    });

    it('force=true resets cooldown and allows immediate reload', async () => {
      const conv = makeConversation({ id: 'force-reload' });
      useChatStore.setState({ conversations: [conv] });

      mockApiClient.getMessages.mockResolvedValue({ items: [], total: 0 });

      // First call — succeeds, sets cooldown
      await useChatStore.getState().loadMessagesFromServer('force-reload');
      expect(mockApiClient.getMessages).toHaveBeenCalledTimes(1);

      // Immediate second call without force — skipped (within cooldown)
      mockApiClient.getMessages.mockClear();
      await useChatStore.getState().loadMessagesFromServer('force-reload');
      expect(mockApiClient.getMessages).not.toHaveBeenCalled();

      // Force call — bypasses cooldown
      mockApiClient.getMessages.mockClear();
      mockApiClient.getMessages.mockResolvedValue({ items: [], total: 0 });
      await useChatStore.getState().loadMessagesFromServer('force-reload', { force: true });
      expect(mockApiClient.getMessages).toHaveBeenCalledTimes(1);

      // After force, cooldown resets — another normal call within cooldown is skipped
      mockApiClient.getMessages.mockClear();
      await useChatStore.getState().loadMessagesFromServer('force-reload');
      expect(mockApiClient.getMessages).not.toHaveBeenCalled();
    });

    it('does not duplicate messages when server returns same messages as local', async () => {
      // If local and server have the exact same messages, no duplicates should appear
      const conv = makeConversation({ id: 'no-dup-sync' });
      conv.messages = [
        makeMessage({ id: 'msg-1', role: 'user', content: 'Hello' }),
        makeMessage({ id: 'msg-2', role: 'assistant', content: 'Hi there' }),
      ];
      useChatStore.setState({ conversations: [conv] });

      mockApiClient.getMessages.mockResolvedValue({
        items: [
          {
            _id: 'mongo-1', message_id: 'msg-1', conversation_id: 'no-dup-sync',
            role: 'user', content: 'Hello', created_at: '2026-02-01T00:00:00Z',
            metadata: { turn_id: 'turn-1' },
          },
          {
            _id: 'mongo-2', message_id: 'msg-2', conversation_id: 'no-dup-sync',
            role: 'assistant', content: 'Hi there', created_at: '2026-02-01T00:00:01Z',
            metadata: { turn_id: 'turn-1', is_final: true },
          },
        ],
        total: 2,
      });

      await useChatStore.getState().loadMessagesFromServer('no-dup-sync');

      const updatedConv = useChatStore.getState().conversations.find(c => c.id === 'no-dup-sync');
      // Should still have exactly 2 messages — no duplicates
      expect(updatedConv!.messages).toHaveLength(2);
      expect(updatedConv!.messages[0].id).toBe('msg-1');
      expect(updatedConv!.messages[1].id).toBe('msg-2');
    });

    it('handles server returning empty items while local has messages (no data loss)', async () => {
      const conv = makeConversation({ id: 'empty-server' });
      conv.messages = [
        makeMessage({ id: 'local-msg', role: 'user', content: 'Existing message' }),
      ];
      useChatStore.setState({ conversations: [conv] });

      // Server returns no items (e.g., messages deleted on server)
      mockApiClient.getMessages.mockResolvedValue({ items: [], total: 0 });

      await useChatStore.getState().loadMessagesFromServer('empty-server');

      // Local messages should be preserved (empty response doesn't clear local state)
      const updatedConv = useChatStore.getState().conversations.find(c => c.id === 'empty-server');
      expect(updatedConv!.messages).toHaveLength(1);
      expect(updatedConv!.messages[0].content).toBe('Existing message');
    });

    it('handles loadMessagesFromServer for conversation not in local store', async () => {
      // If the conversation doesn't exist locally, the function should still work
      // (hasLocalMessages will be false, conv will be undefined)
      useChatStore.setState({ conversations: [] });

      mockApiClient.getMessages.mockResolvedValue({
        items: [
          {
            _id: 'mongo-1', message_id: 'msg-1', conversation_id: 'nonexistent',
            role: 'user', content: 'Hello', created_at: '2026-02-01T00:00:00Z',
            metadata: { turn_id: 'turn-1' },
          },
        ],
        total: 1,
      });

      // Should not throw — just won't find the conversation to update
      await expect(
        useChatStore.getState().loadMessagesFromServer('nonexistent')
      ).resolves.toBeUndefined();
    });
  });

  it('does not infer interruption from a non-final answer rehydrated from localStorage', async () => {
    (global as unknown).__mockStorageMode = 'localStorage';
    window.localStorage.setItem('caipe-chat-history', JSON.stringify({
      state: {
        activeConversationId: 'local-conversation',
        conversations: [{
          id: 'local-conversation', title: 'Example chat',
          createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
          messages: [{
            id: 'pending-local', role: 'assistant', content: 'Partial response',
            timestamp: '2026-01-01T00:00:00Z', isFinal: false,
          }],
        }],
      },
      version: 0,
    }));

    await jest.isolateModulesAsync(async () => {
      const { useChatStore: localStore } = await import('../chat-store');
      expect(localStore.getState().conversations[0].messages[0].isInterrupted).toBe(false);
    });
  });

  // --------------------------------------------------------------------------
  // loadMessagesFromServer — history hydration
  // --------------------------------------------------------------------------

  describe('loadMessagesFromServer — history hydration', () => {
    it('hydrates conversations from the messages collection', async () => {
      const conv = makeConversation({ id: 'conv-history' });
      useChatStore.setState({ conversations: [conv] });

      mockApiClient.getMessages.mockResolvedValue({
        items: [
          {
            _id: 'mongo-user',
            message_id: 'msg-user',
            conversation_id: 'conv-history',
            role: 'user',
            content: 'What changed in prod?',
            created_at: '2025-01-01T00:00:00Z',
            metadata: { turn_id: 'turn-1' },
          },
          {
            _id: 'mongo-assistant',
            message_id: 'msg-assistant',
            conversation_id: 'conv-history',
            role: 'assistant',
            content: 'Here is the summary.',
            created_at: '2025-01-01T00:00:01Z',
            metadata: {
              turn_id: 'turn-1',
              is_final: true,
              task_id: 'task-1',
              run_id: 'run-1',
              kind: 'run_response',
              execution_context_id: 'isolated-run-context',
            },
          },
        ],
        total: 2,
        page: 1,
        page_size: 100,
        has_more: false,
      });

      await useChatStore.getState().loadMessagesFromServer('conv-history', { force: true });

      expect(mockApiClient.getMessages).toHaveBeenCalledWith(
        'conv-history',
        { page: 1, page_size: 10, order: 'latest' },
      );

      const updatedConv = useChatStore.getState().conversations.find(
        c => c.id === 'conv-history',
      );
      expect(updatedConv!.messages).toHaveLength(2);
      expect(updatedConv!.messages[1].content).toBe('Here is the summary.');
      expect(updatedConv!.messages[1].autonomousRunId).toBe('run-1');
      expect(updatedConv!.messages[1].autonomousMessageKind).toBe('run_response');
      expect(updatedConv!.messages[1].autonomousExecutionContextId).toBe(
        'isolated-run-context',
      );
    });

    it('prepends the next 10-message page when older history is requested', async () => {
      const conv = makeConversation({ id: 'paged-history' });
      useChatStore.setState({ conversations: [conv] });
      mockApiClient.getMessages
        .mockResolvedValueOnce({
          items: [
            {
              message_id: 'newer', conversation_id: 'paged-history', role: 'assistant',
              content: 'Newest answer', created_at: '2025-01-02T00:00:00Z',
              metadata: { turn_id: 'turn-2', is_final: true },
            },
          ],
          total: 2, page: 1, page_size: 10, has_more: true,
        })
        .mockResolvedValueOnce({
          items: [
            {
              message_id: 'older', conversation_id: 'paged-history', role: 'user',
              content: 'Older question', created_at: '2025-01-01T00:00:00Z',
              metadata: {
                turn_id: 'turn-1', is_final: true, run_id: 'older-run',
                kind: 'run_request', execution_context_id: 'older-context',
              },
            },
          ],
          total: 2, page: 2, page_size: 10, has_more: false,
        });

      await useChatStore.getState().loadMessagesFromServer('paged-history', { force: true });
      await useChatStore.getState().loadOlderMessagesFromServer('paged-history');

      expect(mockApiClient.getMessages).toHaveBeenNthCalledWith(2, 'paged-history', {
        page: 2,
        page_size: 10,
        order: 'latest',
      });
      const messages = useChatStore.getState().conversations[0].messages;
      expect(messages.map((message) => message.id)).toEqual(['older', 'newer']);
      expect(messages[0]).toMatchObject({
        autonomousRunId: 'older-run', autonomousMessageKind: 'run_request',
        autonomousExecutionContextId: 'older-context',
      });
      expect(useChatStore.getState().messageHistory['paged-history']).toMatchObject({
        nextPage: 3,
        hasMore: false,
        isLoadingOlder: false,
      });
    });
  });

  describe('saveMessagesToServer — queued batches', () => {
    it('anchors all queued prompts before dispatch without saving an unfinished answer', async () => {
      const turnId = 'turn-detached';
      useChatStore.setState({ conversations: [makeConversation({
        id: 'detached-conversation', messages: [
          makeMessage({ id: 'prompt-one', role: 'user', content: 'First', turnId }),
          makeMessage({ id: 'prompt-two', role: 'user', content: 'Second', turnId }),
          makeMessage({ id: 'reply', role: 'assistant', content: '', turnId, isFinal: false }),
        ],
      })] });
      await useChatStore.getState().saveMessagesToServer('detached-conversation', {
        skipNonFinal: true, requireSuccess: true,
      });
      expect(mockApiClient.addMessage.mock.calls.map(([, message]) => message.message_id))
        .toEqual(['prompt-one', 'prompt-two']);
      expect(mockApiClient.addMessage).toHaveBeenCalledWith('detached-conversation',
        expect.objectContaining({ metadata: expect.objectContaining({ turn_id: turnId }) }));
    });

    it('rejects a failed admission save instead of allowing an unanchored run', async () => {
      useChatStore.setState({ conversations: [makeConversation({
        id: 'failed-anchor', messages: [
          makeMessage({ id: 'prompt', role: 'user', content: 'Hello', turnId: 'turn-anchor' }),
          makeMessage({ id: 'reply', role: 'assistant', content: '', turnId: 'turn-anchor', isFinal: false }),
        ],
      })] });
      mockApiClient.addMessage.mockRejectedValueOnce(new Error('Database unavailable'));
      await expect(useChatStore.getState().saveMessagesToServer('failed-anchor', {
        skipNonFinal: true, requireSuccess: true,
      })).rejects.toThrow('Database unavailable');
      // Best-effort periodic saves keep their existing error behavior.
      mockApiClient.addMessage.mockRejectedValueOnce(new Error('Database unavailable'));
      await expect(useChatStore.getState().saveMessagesToServer('failed-anchor', {
        skipNonFinal: true,
      })).resolves.toBeUndefined();
    });

    it('persists every user bubble sharing the latest assistant turn', async () => {
      const turnId = 'turn-batch';
      const conv = makeConversation({
        id: 'queued-batch',
        messages: [
          makeMessage({ id: 'user-1', role: 'user', content: 'First', turnId }),
          makeMessage({ id: 'user-2', role: 'user', content: 'Second', turnId }),
          makeMessage({ id: 'user-3', role: 'user', content: 'Third', turnId }),
          makeMessage({
            id: 'assistant-1', role: 'assistant', content: 'Combined answer', turnId, isFinal: true,
          }),
        ],
      });
      useChatStore.setState({ conversations: [conv] });

      await useChatStore.getState().saveMessagesToServer('queued-batch');

      expect(mockApiClient.addMessage).toHaveBeenCalledTimes(4);
      expect(mockApiClient.addMessage.mock.calls.map(([, message]) => message.message_id)).toEqual([
        'user-1', 'user-2', 'user-3', 'assistant-1',
      ]);
    });

    it('persists the selected cancelled turn after a newer turn starts', async () => {
      const conv = makeConversation({
        id: 'example-chat',
        messages: [
          makeMessage({ id: 'first-prompt', role: 'user', turnId: 'first-turn' }),
          makeMessage({ id: 'first-reply', role: 'assistant', turnId: 'first-turn', isFinal: true, turnStatus: 'cancelled' }),
          makeMessage({ id: 'second-prompt', role: 'user', turnId: 'second-turn' }),
          makeMessage({ id: 'second-reply', role: 'assistant', turnId: 'second-turn', isFinal: false }),
        ],
      });
      useChatStore.setState({ conversations: [conv] });

      await useChatStore.getState().saveMessagesToServer(conv.id, { assistantMessageId: 'first-reply' });

      expect(mockApiClient.addMessage.mock.calls.map(([, message]) => message.message_id))
        .toEqual(['first-prompt', 'first-reply']);
      expect(mockApiClient.addMessage).toHaveBeenLastCalledWith(conv.id, expect.objectContaining({
        metadata: expect.objectContaining({ turn_id: 'first-turn', turn_status: 'cancelled' }),
      }));
    });
  });

  // --------------------------------------------------------------------------
  // loadConversationsFromServer — deletion sync
  // --------------------------------------------------------------------------

  describe('loadConversationsFromServer — deletion sync', () => {
    it('coalesces concurrent loadConversationsFromServer calls', async () => {
      let resolveGet: (value: {
        items: Array<{ _id: string; title: string; created_at: string; updated_at: string }>;
        total: number;
        page: number;
        page_size: number;
        has_more: boolean;
      }) => void;
      const getPromise = new Promise<{
        items: Array<{ _id: string; title: string; created_at: string; updated_at: string }>;
        total: number;
        page: number;
        page_size: number;
        has_more: boolean;
      }>((resolve) => {
        resolveGet = resolve;
      });
      mockApiClient.getConversations.mockReturnValue(getPromise);

      const first = useChatStore.getState().loadConversationsFromServer();
      const second = useChatStore.getState().loadConversationsFromServer();

      expect(mockApiClient.getConversations).toHaveBeenCalledTimes(1);

      resolveGet!({
        items: [
          {
            _id: 'shared-load',
            title: 'Shared load',
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
        has_more: false,
      });

      await Promise.all([first, second]);
      expect(useChatStore.getState().conversations.map((c) => c.id)).toContain('shared-load');
    });

    it('preserves scheduled-run metadata from the server conversation list', async () => {
      mockApiClient.getConversations.mockResolvedValue({
        items: [
          {
            _id: 'scheduled-conversation',
            title: 'Scheduled Chat',
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            metadata: {
              source: 'scheduler',
              schedule_id: 'sched_123',
              schedule_title: 'Daily platform report',
            },
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
        has_more: false,
      });

      await useChatStore.getState().loadConversationsFromServer();

      expect(useChatStore.getState().conversations[0]?.metadata).toEqual({
        source: 'scheduler',
        schedule_id: 'sched_123',
        schedule_title: 'Daily platform report',
      });
    });

    it('preserves autonomous provenance from the server conversation list', async () => {
      mockApiClient.getConversations.mockResolvedValue({
        items: [
          {
            _id: 'autonomous-conversation',
            title: '[Autonomous] Review open pull requests',
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            source: 'autonomous',
            task_id: 'review-open-prs-a1b2',
            metadata: { task_name: 'Review open pull requests' },
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
        has_more: false,
      });

      await useChatStore.getState().loadConversationsFromServer();

      expect(useChatStore.getState().conversations[0]).toMatchObject({
        source: 'autonomous',
        task_id: 'review-open-prs-a1b2',
        metadata: { task_name: 'Review open pull requests' },
      });
    });

    it('loads API conversations in 30-item pages with an explicit filter', async () => {
      mockApiClient.getConversations
        .mockResolvedValueOnce({
          items: [
            {
              _id: 'api-conversation-1',
              title: 'First API Chat',
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              source: 'api',
            },
          ],
          total: 1,
          page: 1,
          page_size: 30,
          has_more: true,
        })
        .mockResolvedValueOnce({
          items: [
            {
              _id: 'api-conversation-2',
              title: 'Second API Chat',
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              source: 'api',
            },
          ],
          total: 2,
          page: 2,
          page_size: 30,
          has_more: false,
        });

      await useChatStore.getState().loadConversationsFromServer({ filter: 'api' });
      await useChatStore.getState().loadConversationsFromServer({ filter: 'api', append: true });

      expect(mockApiClient.getConversations).toHaveBeenNthCalledWith(1, {
        page: 1,
        page_size: 30,
        source: 'api',
        client_type: null,
      });
      expect(mockApiClient.getConversations).toHaveBeenNthCalledWith(2, {
        page: 2,
        page_size: 30,
        source: 'api',
        client_type: null,
      });
      expect(useChatStore.getState().conversations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'api-conversation-1', source: 'api' }),
          expect.objectContaining({ id: 'api-conversation-2', source: 'api' }),
        ]),
      );
    });

    it('removes conversations that exist locally but not on server', async () => {
      // Local state has 3 conversations
      const conv1 = makeConversation({ id: 'keep-1', title: 'Keep Me' });
      const conv2 = makeConversation({ id: 'delete-me', title: 'Deleted on Other Browser' });
      const conv3 = makeConversation({ id: 'keep-2', title: 'Keep Me Too' });

      useChatStore.setState({
        conversations: [conv1, conv2, conv3],
        activeConversationId: 'keep-1',
      });

      // Server only returns 2 of them (conv2 was deleted on another device)
      mockApiClient.getConversations.mockResolvedValue({
        items: [
          { _id: 'keep-1', title: 'Keep Me', created_at: new Date().toISOString(), updated_at: new Date().toISOString() },
          { _id: 'keep-2', title: 'Keep Me Too', created_at: new Date().toISOString(), updated_at: new Date().toISOString() },
        ],
        total: 2,
        page: 1,
        page_size: 100,
        has_more: false,
      });

      await useChatStore.getState().loadConversationsFromServer();

      const convIds = useChatStore.getState().conversations.map(c => c.id);
      expect(convIds).toContain('keep-1');
      expect(convIds).toContain('keep-2');
      expect(convIds).not.toContain('delete-me');
    });

    it('preserves local-only conversations that are actively streaming', async () => {
      const streamingConv = makeConversation({ id: 'streaming-new', title: 'Just Created' });

      // Simulate that this conversation is currently streaming
      const streamingMap = new Map();
      streamingMap.set('streaming-new', { conversationId: 'streaming-new', messageId: 'msg-1', client: {} });

      useChatStore.setState({
        conversations: [streamingConv],
        streamingConversations: streamingMap,
      });

      // Server has no conversations (it was just created, server hasn't caught up)
      mockApiClient.getConversations.mockResolvedValue({
        items: [],
        total: 0,
        page: 1,
        page_size: 100,
        has_more: false,
      });

      await useChatStore.getState().loadConversationsFromServer();

      const convIds = useChatStore.getState().conversations.map(c => c.id);
      expect(convIds).toContain('streaming-new');
    });

    it('preserves active conversation even when absent from server response (audit/shared scenario)', async () => {
      // When the active conversation belongs to another user (audit/shared),
      // the server response won't include it. It must be preserved as a
      // local-only entry so the user doesn't lose their view.
      const conv1 = makeConversation({ id: 'still-here', title: 'Still Here' });
      const auditConv = makeConversation({ id: 'audit-conv', title: 'Audit Conversation', messages: [makeMessage()] });

      useChatStore.setState({
        conversations: [conv1, auditConv],
        activeConversationId: 'audit-conv', // User is viewing this audit conversation
      });

      // Server only returns conv1 (audit-conv belongs to another user)
      mockApiClient.getConversations.mockResolvedValue({
        items: [
          { _id: 'still-here', title: 'Still Here', created_at: new Date().toISOString(), updated_at: new Date().toISOString() },
        ],
        total: 1,
        page: 1,
        page_size: 100,
        has_more: false,
      });

      await useChatStore.getState().loadConversationsFromServer();

      // Active conversation should be preserved as local-only entry
      const convIds = useChatStore.getState().conversations.map(c => c.id);
      expect(convIds).toContain('audit-conv');
      expect(convIds).toContain('still-here');
      expect(useChatStore.getState().activeConversationId).toBe('audit-conv');
    });

    it('preserves active conversation with zero messages (race condition)', async () => {
      // When a user navigates to an audit conversation via URL,
      // loadMessagesFromServer runs async. If loadConversationsFromServer
      // fires before messages arrive, the conversation has 0 messages.
      // It must still be preserved to prevent the infinite spinner.
      const loadingConv = makeConversation({ id: 'loading-conv', title: 'Loading...', messages: [] });

      useChatStore.setState({
        conversations: [loadingConv],
        activeConversationId: 'loading-conv',
      });

      // Server returns empty (audit conversation belongs to another user)
      mockApiClient.getConversations.mockResolvedValue({
        items: [],
        total: 0,
        page: 1,
        page_size: 100,
        has_more: false,
      });

      await useChatStore.getState().loadConversationsFromServer();

      // Conversation must be preserved even with 0 messages
      const convIds = useChatStore.getState().conversations.map(c => c.id);
      expect(convIds).toContain('loading-conv');
      expect(useChatStore.getState().activeConversationId).toBe('loading-conv');
    });

    it('no duplicate when active conversation is also in server response', async () => {
      // If the active conversation IS in the server response (user's own conversation),
      // the local-only preservation should NOT create a duplicate.
      const conv = makeConversation({ id: 'both-conv', title: 'My Conversation', messages: [makeMessage()] });

      useChatStore.setState({
        conversations: [conv],
        activeConversationId: 'both-conv',
      });

      mockApiClient.getConversations.mockResolvedValue({
        items: [
          { _id: 'both-conv', title: 'My Conversation', created_at: new Date().toISOString(), updated_at: new Date().toISOString() },
        ],
        total: 1,
        page: 1,
        page_size: 100,
        has_more: false,
      });

      await useChatStore.getState().loadConversationsFromServer();

      // Should have exactly 1 entry, not duplicated
      const matching = useChatStore.getState().conversations.filter(c => c.id === 'both-conv');
      expect(matching).toHaveLength(1);
    });

    it('preserves in-memory messages for conversations that already have them loaded', async () => {
      // When loadConversationsFromServer refreshes the list, conversations that already
      // have messages loaded in memory should keep them to avoid wiping content on tab switch.
      // Messages are only empty for conversations that have NOT been opened yet.
      const localMsg = makeMessage({ id: 'local-msg', content: 'I have content' });
      const conv = makeConversation({ id: 'has-msgs', title: 'Has Messages', messages: [localMsg] });

      useChatStore.setState({ conversations: [conv] });

      mockApiClient.getConversations.mockResolvedValue({
        items: [
          { _id: 'has-msgs', title: 'Has Messages', created_at: new Date().toISOString(), updated_at: new Date().toISOString() },
        ],
        total: 1,
        page: 1,
        page_size: 100,
        has_more: false,
      });

      await useChatStore.getState().loadConversationsFromServer();

      const updatedConv = useChatStore.getState().conversations.find(c => c.id === 'has-msgs');
      // Messages should be preserved — not wiped to empty
      expect(updatedConv!.messages).toHaveLength(1);
      expect(updatedConv!.messages[0].content).toBe('I have content');
    });

    it('new server conversations without local messages start with empty messages', async () => {
      // Conversations that have NOT been opened locally should start with empty messages.
      // loadMessagesFromServer fills them when the user opens the conversation.
      useChatStore.setState({ conversations: [] });

      mockApiClient.getConversations.mockResolvedValue({
        items: [
          { _id: 'new-conv', title: 'New Conversation', created_at: new Date().toISOString(), updated_at: new Date().toISOString() },
        ],
        total: 1,
        page: 1,
        page_size: 100,
        has_more: false,
      });

      await useChatStore.getState().loadConversationsFromServer();

      const newConv = useChatStore.getState().conversations.find(c => c.id === 'new-conv');
      expect(newConv!.messages).toHaveLength(0);
    });

    it('maps the server viewer sharing flag into local conversations', async () => {
      useChatStore.setState({ conversations: [] });

      mockApiClient.getConversations.mockResolvedValue({
        items: [
          {
            _id: 'shared-recipient',
            title: 'Shared Recipient',
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            viewer_has_shared_access: true,
          },
        ],
        total: 1,
        page: 1,
        page_size: 100,
        has_more: false,
      });

      await useChatStore.getState().loadConversationsFromServer();

      const sharedConv = useChatStore.getState().conversations.find(c => c.id === 'shared-recipient');
      expect(sharedConv!.isSharedWithViewer).toBe(true);
    });

    it('does not preserve non-active non-streaming local-only conversations', async () => {
      // Conversations that are neither active nor streaming should be removed
      // when not present in the server response (FR-004).
      const staleConv = makeConversation({ id: 'stale-conv', title: 'Stale' });

      useChatStore.setState({
        conversations: [staleConv],
        activeConversationId: 'some-other-id', // Different from stale-conv
      });

      mockApiClient.getConversations.mockResolvedValue({
        items: [],
        total: 0,
        page: 1,
        page_size: 100,
        has_more: false,
      });

      await useChatStore.getState().loadConversationsFromServer();

      const convIds = useChatStore.getState().conversations.map(c => c.id);
      expect(convIds).not.toContain('stale-conv');
    });

    it('skips loading in localStorage mode', async () => {
      (global as unknown).__mockStorageMode = 'localStorage';

      useChatStore.setState({
        conversations: [makeConversation()],
      });

      await useChatStore.getState().loadConversationsFromServer();

      // Should not call API
      expect(mockApiClient.getConversations).not.toHaveBeenCalled();
    });

    it('preserves conversations on API error (does not clear)', async () => {
      const conv = makeConversation({ id: 'error-safe', title: 'Safe' });
      useChatStore.setState({ conversations: [conv] });

      mockApiClient.getConversations.mockRejectedValue(new Error('Server down'));

      await useChatStore.getState().loadConversationsFromServer();

      // Conversations should still be there
      expect(useChatStore.getState().conversations).toHaveLength(1);
      expect(useChatStore.getState().conversations[0].id).toBe('error-safe');
    });

    it('uses server title over empty local title', async () => {
      const conv = makeConversation({ id: 'title-test', title: '' });
      useChatStore.setState({ conversations: [conv] });

      mockApiClient.getConversations.mockResolvedValue({
        items: [
          { _id: 'title-test', title: 'Server Title', created_at: new Date().toISOString(), updated_at: new Date().toISOString() },
        ],
        total: 1,
        page: 1,
        page_size: 100,
        has_more: false,
      });

      await useChatStore.getState().loadConversationsFromServer();

      const updatedConv = useChatStore.getState().conversations.find(c => c.id === 'title-test');
      expect(updatedConv!.title).toBe('Server Title');
    });
  });

  // --------------------------------------------------------------------------
  // setConversationStreaming — unviewed tracking
  // --------------------------------------------------------------------------

  describe('setConversationStreaming — unviewed tracking', () => {
    it('setConversationStreaming(null) triggers post-stream save', async () => {
      const conv = makeConversation({ id: 'auto-save-conv' });
      const msg = makeMessage({ id: 'auto-save-msg', content: 'Auto saved' });
      conv.messages = [msg];

      useChatStore.setState({ conversations: [conv] });

      // Start streaming
      useChatStore.getState().setConversationStreaming('auto-save-conv', {
        conversationId: 'auto-save-conv',
        messageId: 'auto-save-msg',
        client: {} as unknown,
      });

      expect(useChatStore.getState().isStreaming).toBe(true);

      // Stop streaming
      useChatStore.getState().setConversationStreaming('auto-save-conv', null);

      expect(useChatStore.getState().isStreaming).toBe(false);

      // Advance timers — post-stream save should happen
      jest.advanceTimersByTime(1000);
      await jest.runAllTimersAsync();

      expect(mockApiClient.addMessage).toHaveBeenCalled();
    });

    it('persists the completed reply and its events when a queued turn starts immediately', async () => {
      const firstEvent = createStreamEvent('content', { text: 'The first reply' });
      const conv = makeConversation({
        messages: [
          makeMessage({ id: 'first-prompt', turnId: 'first-turn' }),
          makeMessage({ id: 'first-reply', role: 'assistant', turnId: 'first-turn', content: 'The first reply', isFinal: true }),
        ],
        streamEvents: [firstEvent],
      });
      useChatStore.setState({ conversations: [conv], activeConversationId: conv.id });
      const store = useChatStore.getState();
      store.setConversationStreaming(conv.id, { conversationId: conv.id, messageId: 'first-reply', client: {} });
      store.setConversationStreaming(conv.id, null);
      store.clearStreamEvents(conv.id);
      store.addMessage(conv.id, { role: 'user', content: 'Next question' }, 'next-turn');
      const nextReplyId = store.addMessage(conv.id, { role: 'assistant', content: '' }, 'next-turn');
      store.setConversationStreaming(conv.id, { conversationId: conv.id, messageId: nextReplyId, client: {} });

      await jest.advanceTimersByTimeAsync(500);

      expect(mockApiClient.addMessage.mock.calls.map(([, message]) => message.message_id)).toEqual(['first-prompt', 'first-reply']);
      expect(mockApiClient.addMessage).toHaveBeenLastCalledWith(conv.id, expect.objectContaining({
        message_id: 'first-reply',
        role: 'assistant',
        content: 'The first reply',
        metadata: expect.objectContaining({ is_final: true, turn_id: 'first-turn' }),
        stream_events: [expect.objectContaining({ id: firstEvent.id, content: 'The first reply' })],
      }));
    });

    it('marks conversation unviewed when streaming stops and a different conversation is active', () => {
      const conv1 = makeConversation({ id: 'active-conv' });
      const conv2 = makeConversation({ id: 'background-conv' });
      useChatStore.setState({
        conversations: [conv1, conv2],
        activeConversationId: 'active-conv',
      });

      useChatStore.getState().setConversationStreaming('background-conv', {
        conversationId: 'background-conv',
        messageId: 'msg-1',
        client: {} as unknown,
      });

      useChatStore.getState().setConversationStreaming('background-conv', null);

      expect(useChatStore.getState().hasUnviewedMessages('background-conv')).toBe(true);
      expect(useChatStore.getState().hasUnviewedMessages('active-conv')).toBe(false);
    });

    it('does not trigger save when streaming starts', () => {
      const conv = makeConversation({ id: 'no-save-start' });
      useChatStore.setState({ conversations: [conv] });

      useChatStore.getState().setConversationStreaming('no-save-start', {
        conversationId: 'no-save-start',
        messageId: 'msg-1',
        client: {} as unknown,
      });

      jest.advanceTimersByTime(1000);

      // Should not have called addMessage
      expect(mockApiClient.addMessage).not.toHaveBeenCalled();
    });
  });

  // --------------------------------------------------------------------------
  // createConversation — MongoDB sync
  // --------------------------------------------------------------------------

  describe('createConversation', () => {
    it('creates conversation on server in MongoDB mode', async () => {
      const id = await useChatStore.getState().createConversation('agent-1');

      expect(id).toBe('server-generated-id');
      expect(useChatStore.getState().conversations).toHaveLength(1);
      expect(useChatStore.getState().activeConversationId).toBe(id);

      expect(mockApiClient.createConversation).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'New Conversation',
          client_type: 'webui',
          agent_id: 'agent-1',
        })
      );
    });

    it('persists an app-scoped title and metadata on server and local state', async () => {
      const metadata = {
        conversation_surface: 'agentic-app',
        agentic_app_id: 'weather',
        agentic_app_agent_id: 'agent-weather',
      };

      const id = await useChatStore.getState().createConversation('agent-weather', {
        title: 'Weather Lab Assistant',
        metadata,
      });

      expect(mockApiClient.createConversation).toHaveBeenCalledWith({
        title: 'Weather Lab Assistant',
        client_type: 'webui',
        agent_id: 'agent-weather',
        metadata,
      });
      expect(useChatStore.getState().conversations.find((item) => item.id === id)).toEqual(
        expect.objectContaining({ title: 'Weather Lab Assistant', metadata }),
      );
    });

    it('does not call server in localStorage mode', async () => {
      (global as unknown).__mockStorageMode = 'localStorage';

      // The store is already created, but createConversation checks
      // getStorageMode() internally on each call
      const id = await useChatStore.getState().createConversation('agent-1');

      expect(id).toBeDefined();
      expect(useChatStore.getState().conversations).toHaveLength(1);
      // In localStorage mode, should not call server
      expect(mockApiClient.createConversation).not.toHaveBeenCalled();
    });

    it('rejects missing agent id', async () => {
      await expect(useChatStore.getState().createConversation('')).rejects.toThrow(
        'agentId is required',
      );
    });
  });

  // --------------------------------------------------------------------------
  // deleteConversation — MongoDB sync
  // --------------------------------------------------------------------------

  describe('deleteConversation', () => {
    it('removes conversation locally and from server in MongoDB mode', async () => {
      const conv1 = makeConversation({ id: 'del-1', title: 'Delete Me' });
      const conv2 = makeConversation({ id: 'del-2', title: 'Keep Me' });

      useChatStore.setState({
        conversations: [conv1, conv2],
        activeConversationId: 'del-1',
      });

      await useChatStore.getState().deleteConversation('del-1');

      // Local state should be updated immediately
      expect(useChatStore.getState().conversations).toHaveLength(1);
      expect(useChatStore.getState().conversations[0].id).toBe('del-2');

      // Active should switch to next
      expect(useChatStore.getState().activeConversationId).toBe('del-2');

      // Server should be called
      expect(mockApiClient.deleteConversation).toHaveBeenCalledWith('del-1');
    });

    it('sets active to null when deleting last conversation', async () => {
      const conv = makeConversation({ id: 'last-one' });

      useChatStore.setState({
        conversations: [conv],
        activeConversationId: 'last-one',
      });

      await useChatStore.getState().deleteConversation('last-one');

      expect(useChatStore.getState().conversations).toHaveLength(0);
      expect(useChatStore.getState().activeConversationId).toBeNull();
    });

    it('handles server 404 gracefully (conversation never saved)', async () => {
      mockApiClient.deleteConversation.mockRejectedValue(new Error('not found'));

      const conv = makeConversation({ id: 'never-saved' });
      useChatStore.setState({
        conversations: [conv],
        activeConversationId: 'never-saved',
      });

      // Should not throw
      await expect(
        useChatStore.getState().deleteConversation('never-saved')
      ).resolves.toBeUndefined();

      // Local state should still be cleaned up
      expect(useChatStore.getState().conversations).toHaveLength(0);
    });

    it('restores the conversation and rethrows when the server refuses the delete', async () => {
      // A conversation shared with — but not owned by — the viewer: the server
      // returns 403 and keeps the row, so hiding it locally would make it
      // reappear on the next hydrate.
      const forbidden = Object.assign(new Error('Forbidden'), { status: 403 });
      mockApiClient.deleteConversation.mockRejectedValue(forbidden);

      const conv1 = makeConversation({ id: 'keep-1' });
      const conv2 = makeConversation({ id: 'shared-2' });
      const conv3 = makeConversation({ id: 'keep-3' });

      useChatStore.setState({
        conversations: [conv1, conv2, conv3],
        activeConversationId: 'shared-2',
      });

      await expect(
        useChatStore.getState().deleteConversation('shared-2')
      ).rejects.toThrow('Forbidden');

      // Restored in place, active selection unchanged
      expect(useChatStore.getState().conversations.map((c) => c.id)).toEqual([
        'keep-1',
        'shared-2',
        'keep-3',
      ]);
      expect(useChatStore.getState().activeConversationId).toBe('shared-2');
    });

    it('treats a 404 status as an accepted delete even when the message differs', async () => {
      mockApiClient.deleteConversation.mockRejectedValue(
        Object.assign(new Error('Conversation unavailable'), { status: 404 })
      );

      const conv = makeConversation({ id: 'gone' });
      useChatStore.setState({ conversations: [conv], activeConversationId: 'gone' });

      await expect(
        useChatStore.getState().deleteConversation('gone')
      ).resolves.toBeUndefined();
      expect(useChatStore.getState().conversations).toHaveLength(0);
    });
  });

  // --------------------------------------------------------------------------
  // addMessage
  // --------------------------------------------------------------------------

  describe('addMessage', () => {
    it('adds message to conversation and returns message ID', () => {
      const conv = makeConversation({ id: 'add-msg-test' });
      useChatStore.setState({ conversations: [conv] });

      const msgId = useChatStore.getState().addMessage('add-msg-test', {
        role: 'user',
        content: 'Hello world',
      }, 'turn-1');

      expect(msgId).toBeDefined();

      const updated = useChatStore.getState().conversations.find(c => c.id === 'add-msg-test');
      expect(updated!.messages).toHaveLength(1);
      expect(updated!.messages[0].content).toBe('Hello world');
      expect(updated!.messages[0].role).toBe('user');
      expect(updated!.messages[0].turnId).toBe('turn-1');
    });

    describe("automatic conversation titles", () => {
      const fallback = "What is the status of the scheduled tasks?";
      const generated = "Review scheduled tasks";
      const titledResponse = (...events: Array<Record<string, string>>) => ({
        ok: true,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            const payload = events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("");
            controller.enqueue(new TextEncoder().encode(payload));
            controller.close();
          },
        }),
      }) as unknown as Response;
      const result = () => titledResponse({ type: "content", text: "Review scheduled" },
        { type: "content", text: " tasks" }, { type: "done" });
      let fetchTitle: jest.SpiedFunction<typeof fetch>;

      beforeEach(() => { fetchTitle = jest.spyOn(globalThis, "fetch"); });
      afterEach(() => fetchTitle.mockRestore());

      function firstMessage(content = fallback, options: Partial<Conversation> = {}) {
        const convo = makeConversation({ title: "New Conversation", ...options });
        useChatStore.setState({ conversations: [convo] });
        useChatStore.getState().addMessage(convo.id, { role: "user", content });
        return convo;
      }

      it("shows the fallback immediately and replaces it with the completed result only once", async () => {
        fetchTitle.mockResolvedValue(result());
        mockApiClient.updateConversation.mockResolvedValueOnce({ title: fallback } as Awaited<ReturnType<typeof apiClient.updateConversation>>)
          .mockResolvedValueOnce({ title: generated } as Awaited<ReturnType<typeof apiClient.updateConversation>>);
        const convo = firstMessage();
        expect(useChatStore.getState().conversations.find(item => item.id === convo.id)?.title).toBe(fallback);
        useChatStore.getState().addMessage(convo.id, { role: "user", content: "Second question" });
        await jest.advanceTimersByTimeAsync(0);
        expect(fetchTitle).toHaveBeenCalledTimes(1);
        expect(fetchTitle).toHaveBeenCalledWith("/api/ai/assist", expect.objectContaining({
          method: "POST", body: JSON.stringify({ task: "conversation-title", context: { current_value: fallback } }),
        }));
        expect(mockApiClient.updateConversation.mock.calls).toEqual([
          [convo.id, { title: fallback, expected_title: "New Conversation" }],
          [convo.id, { title: generated, expected_title: fallback }],
        ]);
        expect(useChatStore.getState().conversations[0].title).toBe(generated);
      });

      it.each(["New Conversation", fallback])("keeps the generated title when older history returns %s", async (staleTitle) => {
        let finishHistory!: (value: Awaited<ReturnType<typeof apiClient.getConversations>>) => void;
        let finishTitle!: (value: Response) => void;
        mockApiClient.getConversations.mockImplementationOnce(() => new Promise(resolve => { finishHistory = resolve; }));
        fetchTitle.mockImplementationOnce(() => new Promise(resolve => { finishTitle = resolve; }));
        mockApiClient.updateConversation.mockResolvedValueOnce({ title: fallback } as Awaited<ReturnType<typeof apiClient.updateConversation>>)
          .mockResolvedValueOnce({ title: generated } as Awaited<ReturnType<typeof apiClient.updateConversation>>);
        const convo = firstMessage();
        const loading = useChatStore.getState().loadConversationsFromServer();
        await jest.advanceTimersByTimeAsync(0);
        finishTitle(result());
        await jest.advanceTimersByTimeAsync(0);
        expect(useChatStore.getState().conversations[0].title).toBe(generated);
        finishHistory({
          items: [{ _id: convo.id, title: staleTitle, created_at: convo.createdAt, updated_at: convo.updatedAt }],
          total: 1, page: 1, page_size: 30, has_more: false,
        } as Awaited<ReturnType<typeof apiClient.getConversations>>);
        await loading;
        expect(useChatStore.getState().conversations[0].title).toBe(generated);
      });

      it("keeps the provisional title when a list read races the first save", async () => {
        let finishSave!: (value: Awaited<ReturnType<typeof apiClient.updateConversation>>) => void;
        mockApiClient.updateConversation.mockImplementationOnce(() => new Promise(resolve => { finishSave = resolve; }))
          .mockResolvedValueOnce({ title: generated } as Awaited<ReturnType<typeof apiClient.updateConversation>>);
        fetchTitle.mockResolvedValue(result());
        const convo = firstMessage();
        mockApiClient.getConversations.mockResolvedValueOnce({
          items: [{ _id: convo.id, title: "New Conversation", created_at: convo.createdAt, updated_at: convo.updatedAt }],
          total: 1, page: 1, page_size: 30, has_more: false,
        } as Awaited<ReturnType<typeof apiClient.getConversations>>);
        await useChatStore.getState().loadConversationsFromServer();
        expect(useChatStore.getState().conversations[0].title).toBe(fallback);
        finishSave({ title: fallback } as Awaited<ReturnType<typeof apiClient.updateConversation>>);
        await jest.advanceTimersByTimeAsync(0);
        expect(useChatStore.getState().conversations[0].title).toBe(generated);
      });

      it("titles local chats without a Mongo write and caps the submitted excerpt", async () => {
        (global as unknown).__mockStorageMode = "localStorage";
        fetchTitle.mockResolvedValue(result());
        firstMessage("x".repeat(2500));
        await jest.advanceTimersByTimeAsync(0);
        const request = JSON.parse(String(fetchTitle.mock.calls[0][1]?.body));
        expect(request.context.current_value).toHaveLength(2000);
        expect(mockApiClient.updateConversation).not.toHaveBeenCalled();
        expect(useChatStore.getState().conversations[0].title).toBe(generated);
      });

      it.each([[], [{ type: "error" }]])("keeps the fallback when the generated stream never completes (%j)", async (...events) => {
        fetchTitle.mockResolvedValue(titledResponse({ type: "content", text: "Partial title" }, ...events));
        firstMessage();
        await jest.advanceTimersByTimeAsync(0);
        expect(mockApiClient.updateConversation).toHaveBeenCalledTimes(1);
        expect(useChatStore.getState().conversations[0].title).toBe(fallback);
      });

      it("keeps a same-text manual rename while a local AI title is in flight", async () => {
        (global as unknown).__mockStorageMode = "localStorage";
        let resolveTitle!: (response: Response) => void;
        fetchTitle.mockImplementation(() => new Promise(resolve => { resolveTitle = resolve; }));
        const convo = firstMessage();
        const signal = fetchTitle.mock.calls[0][1]?.signal;
        await useChatStore.getState().updateConversationTitle(convo.id, fallback);
        expect(signal?.aborted).toBe(true);
        resolveTitle(result());
        await jest.advanceTimersByTimeAsync(0);
        expect(useChatStore.getState().conversations[0]).toMatchObject({ title: fallback, titleManuallySet: true });
      });

      it("reconciles a concurrent Mongo rename when the generated update conflicts", async () => {
        fetchTitle.mockResolvedValue(result());
        mockApiClient.updateConversation.mockResolvedValueOnce({} as Awaited<ReturnType<typeof apiClient.updateConversation>>)
          .mockRejectedValueOnce({ status: 409 });
        mockApiClient.getConversation.mockResolvedValueOnce({ title: "Chosen on another tab", title_manually_set: true } as Awaited<ReturnType<typeof apiClient.getConversation>>);
        const convo = firstMessage();
        await jest.advanceTimersByTimeAsync(0);
        expect(mockApiClient.getConversation).toHaveBeenCalledWith(convo.id);
        expect(useChatStore.getState().conversations[0]).toMatchObject({ title: "Chosen on another tab", titleManuallySet: true });
      });

      it("keeps a manual rename when an older automatic Mongo write responds later", async () => {
        fetchTitle.mockResolvedValue(result());
        let completeWrite!: (response: Awaited<ReturnType<typeof apiClient.updateConversation>>) => void;
        mockApiClient.updateConversation
          .mockResolvedValueOnce({} as Awaited<ReturnType<typeof apiClient.updateConversation>>)
          .mockImplementationOnce(() => new Promise(resolve => { completeWrite = resolve; }));
        const convo = firstMessage();
        await jest.advanceTimersByTimeAsync(0);
        expect(mockApiClient.updateConversation).toHaveBeenCalledTimes(2);
        await useChatStore.getState().updateConversationTitle(convo.id, "Manual choice");
        completeWrite({ title: generated } as Awaited<ReturnType<typeof apiClient.updateConversation>>);
        await jest.advanceTimersByTimeAsync(0);
        expect(useChatStore.getState().conversations[0]).toMatchObject({ title: "Manual choice", titleManuallySet: true });
      });

      it.each([
        { title: "Existing name" }, { titleManuallySet: true }, { accessLevel: "shared" as const },
        { messages: [makeMessage({ role: "user", content: "" })] }, { source: "api" as const },
      ])("leaves ineligible conversations alone (%j)", async options => {
        firstMessage(fallback, options);
        await jest.advanceTimersByTimeAsync(0);
        expect(fetchTitle).not.toHaveBeenCalled();
        expect(mockApiClient.updateConversation).not.toHaveBeenCalled();
      });

      it("does not generate for an attachment-only first turn or an ephemeral helper chat", async () => {
        const convo = firstMessage("");
        useChatStore.getState().addMessage(convo.id, { role: "user", content: "Follow-up text" });
        const helper = createEphemeralChatStore();
        const helperId = await helper.getState().createConversation("platform-helper");
        helper.getState().addMessage(helperId, { role: "user", content: "Open helper settings" });
        await jest.advanceTimersByTimeAsync(0);
        expect(fetchTitle).not.toHaveBeenCalled();
        expect(mockApiClient.updateConversation).not.toHaveBeenCalled();
      });
    });
  });

  // --------------------------------------------------------------------------
  // updateMessage
  // --------------------------------------------------------------------------

  describe('updateMessage', () => {
    it('updates message content and isFinal flag', () => {
      const conv = makeConversation({ id: 'update-test' });
      const msg = makeMessage({ id: 'updatable', content: '', isFinal: false });
      conv.messages = [msg];
      useChatStore.setState({ conversations: [conv] });

      useChatStore.getState().updateMessage('update-test', 'updatable', {
        content: 'Final answer here',
        isFinal: true,
      });

      const updated = useChatStore.getState().conversations.find(c => c.id === 'update-test');
      expect(updated!.messages[0].content).toBe('Final answer here');
      expect(updated!.messages[0].isFinal).toBe(true);
    });
  });


  // --------------------------------------------------------------------------
  // cancelConversationRequest — persistence on cancel
  // --------------------------------------------------------------------------

  /** A response body that yields one SSE chunk and then ends (jsdom has no Response). */
  function sseBody(chunk: string): { getReader: () => { read: () => Promise<{ done: boolean; value?: Uint8Array }>; releaseLock: () => void } } {
    let sent = false;
    return {
      getReader: () => ({
        read: async () => {
          if (sent) return { done: true };
          sent = true;
          return { done: false, value: new TextEncoder().encode(chunk) };
        },
        releaseLock: () => {},
      }),
    };
  }

  describe('cancelConversationRequest', () => {
    it('persists Stop before admission as cancelled without sending a backend cancel', async () => {
      const conv = makeConversation({ id: 'example-chat', participants: [{ type: 'agent', id: 'example-agent' }] });
      conv.messages = [
        makeMessage({ id: 'example-prompt', role: 'user', content: 'Add units.', turnId: 'example-turn' }),
        makeMessage({ id: 'example-reply', role: 'assistant', content: '', turnId: 'example-turn' }),
      ];
      const cancelStream = jest.fn();
      const abort = jest.fn();
      useChatStore.setState({
        conversations: [conv],
        isStreaming: true,
        streamingConversations: new Map([[conv.id, {
          conversationId: conv.id, messageId: 'example-reply', client: { abort }, awaitingAdmission: true,
          streamAdapter: { canRecoverOnRefresh: true, cancelStream } as unknown as StreamAdapter,
        }]]),
      });

      useChatStore.getState().cancelConversationRequest(conv.id);
      await jest.runAllTimersAsync();

      expect(abort).toHaveBeenCalledTimes(1);
      expect(cancelStream).not.toHaveBeenCalled();
      expect(useChatStore.getState().isConversationStreaming(conv.id)).toBe(false);
      expect(mockApiClient.addMessage).toHaveBeenCalledWith(conv.id, expect.objectContaining({
        message_id: 'example-reply',
        metadata: expect.objectContaining({ turn_id: 'example-turn', is_final: true, turn_status: 'cancelled' }),
      }));
    });

    it('retains the Engine subscription and draft until the dispatched work drains', async () => {
      const conv = makeConversation({ id: 'example-stop', participants: [{ type: 'agent', id: 'example-agent' }] });
      conv.messages = [makeMessage({ id: 'example-response', role: 'assistant', content: 'partial', isFinal: false })];
      const cancel = jest.fn().mockResolvedValue(true);
      const abort = jest.fn();
      useChatStore.setState({ conversations: [conv], activeConversationId: conv.id, isStreaming: true,
        streamingConversations: new Map([[conv.id, { conversationId: conv.id, messageId: 'example-response', client: { abort },
          streamAdapter: { canRecoverOnRefresh: true, cancelStream: cancel } as unknown as StreamAdapter }]]) });
      useChatStore.getState().cancelConversationRequest(conv.id);
      useChatStore.getState().cancelConversationRequest(conv.id);
      await Promise.resolve();
      jest.advanceTimersByTime(1000);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(abort).not.toHaveBeenCalled();
      expect(useChatStore.getState().streamingConversations.get(conv.id)?.stopping).toBe(true);
      expect(useChatStore.getState().isConversationStreaming(conv.id)).toBe(true);
      expect(useChatStore.getState().conversations[0].messages[0]).toMatchObject({ content: 'partial', isFinal: false });
    });

    it('keeps following the response when cancellation is rejected', async () => {
      const conv = makeConversation({ id: 'example-stop', participants: [{ type: 'agent', id: 'example-agent' }] });
      const abort = jest.fn();
      useChatStore.setState({ conversations: [conv], isStreaming: true,
        streamingConversations: new Map([[conv.id, { conversationId: conv.id, messageId: 'example-response', client: { abort },
          streamAdapter: { canRecoverOnRefresh: true, cancelStream: async () => false } as unknown as StreamAdapter }]]) });
      useChatStore.getState().cancelConversationRequest(conv.id);
      await Promise.resolve();
      await Promise.resolve();
      expect(useChatStore.getState().streamingConversations.get(conv.id)).toMatchObject({ stopping: false, stopError: expect.stringContaining('Could not confirm Stop') });
      expect(abort).not.toHaveBeenCalled();
    });

    it('fences Stop until the server admits the run when admission is unacknowledged', async () => {
      const conv = makeConversation({ id: 'example-stop-early', participants: [{ type: 'agent', id: 'example-agent' }] });
      conv.messages = [makeMessage({ id: 'example-response', role: 'assistant', content: '', isFinal: false })];
      const cancel = jest.fn().mockResolvedValue(false);
      const fence = jest.fn(() => true);
      const abort = jest.fn();
      useChatStore.setState({ conversations: [conv], activeConversationId: conv.id, isStreaming: true,
        streamingConversations: new Map([[conv.id, { conversationId: conv.id, messageId: 'example-response', client: { abort },
          streamAdapter: { canRecoverOnRefresh: false, cancelStream: cancel, requestCancelOnAdmission: fence } as unknown as StreamAdapter }]]) });
      useChatStore.getState().cancelConversationRequest(conv.id);
      await Promise.resolve();
      // The run may not exist yet, so the adapter has to cancel it once the
      // server acknowledges it instead of letting it run with no client.
      expect(fence).toHaveBeenCalledWith({ conversationId: conv.id, agentId: 'example-agent' });
      expect(cancel).not.toHaveBeenCalled();
      // Aborting now would reject the request that carries the run id, so the
      // client connection has to stay open until the adapter cancels the run.
      expect(abort).not.toHaveBeenCalled();
    });

    it('finalizes a stop immediately when the adapter closed an unadmitted stream', async () => {
      const conv = makeConversation({ id: 'example-stop-unadmitted', participants: [{ type: 'agent', id: 'example-agent' }] });
      conv.messages = [makeMessage({ id: 'example-response', role: 'assistant', content: 'partial', isFinal: false })];
      const abort = jest.fn();
      useChatStore.setState({ conversations: [conv], activeConversationId: conv.id, isStreaming: true,
        streamingConversations: new Map([[conv.id, { conversationId: conv.id, messageId: 'example-response', client: { abort },
          streamAdapter: { canRecoverOnRefresh: false, cancelStream: jest.fn().mockResolvedValue(false),
            requestCancelOnAdmission: jest.fn(() => false) } as unknown as StreamAdapter }]]) });

      useChatStore.getState().cancelConversationRequest(conv.id);

      // Nothing was admitted, so there is no run to wait for: the turn is
      // finalized as a cancellation instead of being left stopping.
      expect(useChatStore.getState().streamingConversations.get(conv.id)).toBeUndefined();
      expect(abort).toHaveBeenCalled();
      expect(useChatStore.getState().conversations[0].messages[0]).toMatchObject({ isFinal: true, turnStatus: 'interrupted' });
    });

    it('finalizes a fenced turn once the deferred cancellation is acknowledged', async () => {
      const conv = makeConversation({ id: 'example-stop-deferred', participants: [{ type: 'agent', id: 'example-agent' }] });
      conv.messages = [makeMessage({ id: 'example-response', role: 'assistant', content: 'partial', isFinal: false })];
      const abort = jest.fn();
      useChatStore.setState({ conversations: [conv], activeConversationId: conv.id, isStreaming: true,
        streamingConversations: new Map([[conv.id, { conversationId: conv.id, messageId: 'example-response', client: { abort },
          streamAdapter: { canRecoverOnRefresh: false, cancelStream: jest.fn().mockResolvedValue(false),
            requestCancelOnAdmission: jest.fn(() => true) } as unknown as StreamAdapter }]]) });

      useChatStore.getState().cancelConversationRequest(conv.id);
      await Promise.resolve();
      // The server has not admitted the run yet, so the turn stays registered
      // and stopping instead of being detached.
      expect(useChatStore.getState().streamingConversations.get(conv.id)).toMatchObject({ stopping: true, messageId: 'example-response' });

      useChatStore.getState().resolveDeferredStop(conv.id, 'example-response', true, 'run-late');
      expect(abort).toHaveBeenCalled();
      expect(useChatStore.getState().streamingConversations.get(conv.id)).toBeUndefined();
      expect(useChatStore.getState().conversations[0].messages[0]).toMatchObject({ isFinal: true, turnStatus: 'interrupted' });
    });

    it('keeps a rejected deferred stop retryable against the admitted run', async () => {
      const conv = makeConversation({ id: 'example-stop-retry', participants: [{ type: 'agent', id: 'example-agent' }] });
      conv.messages = [makeMessage({ id: 'example-response', role: 'assistant', content: 'partial', isFinal: false })];
      const cancel = jest.fn().mockResolvedValue(false);
      const adapter = { canRecoverOnRefresh: false, cancelStream: cancel, requestCancelOnAdmission: jest.fn(() => true) };
      useChatStore.setState({ conversations: [conv], activeConversationId: conv.id, isStreaming: true,
        streamingConversations: new Map([[conv.id, { conversationId: conv.id, messageId: 'example-response', client: { abort: jest.fn() },
          streamAdapter: adapter as unknown as StreamAdapter }]]) });

      useChatStore.getState().cancelConversationRequest(conv.id);
      await Promise.resolve();
      useChatStore.getState().resolveDeferredStop(conv.id, 'example-response', false, 'run-late');

      // The run is still live, so the turn stays visible with a retryable stop
      // error instead of being marked interrupted.
      expect(useChatStore.getState().streamingConversations.get(conv.id)).toMatchObject({
        stopping: false,
        stopError: expect.stringContaining('Could not confirm Stop'),
        runId: 'run-late',
      });
      expect(useChatStore.getState().conversations[0].messages[0]).toMatchObject({ isFinal: false });

      // The retry now names the run the server admitted, so it cannot land on a
      // newer turn that has since become the conversation's run.
      adapter.canRecoverOnRefresh = true;
      useChatStore.getState().cancelConversationRequest(conv.id);
      await Promise.resolve();
      expect(cancel).toHaveBeenLastCalledWith(conv.id, 'example-agent', 'run-late');
    });

    it('ignores a deferred stop reply for a turn that is no longer current', async () => {
      const conv = makeConversation({ id: 'example-stop-stale', participants: [{ type: 'agent', id: 'example-agent' }] });
      conv.messages = [makeMessage({ id: 'example-response', role: 'assistant', content: 'partial', isFinal: false })];
      const abort = jest.fn();
      useChatStore.setState({ conversations: [conv], activeConversationId: conv.id, isStreaming: true,
        streamingConversations: new Map([[conv.id, { conversationId: conv.id, messageId: 'newer-response', client: { abort },
          streamAdapter: { canRecoverOnRefresh: true, cancelStream: jest.fn().mockResolvedValue(true) } as unknown as StreamAdapter }]]) });

      useChatStore.getState().resolveDeferredStop(conv.id, 'example-response', true, 'run-late');
      expect(abort).not.toHaveBeenCalled();
      expect(useChatStore.getState().streamingConversations.get(conv.id)).toMatchObject({ messageId: 'newer-response' });
    });

    it('retries the same run after a disconnected Stop and handles only a confirmed release', async () => {
      const conv = makeConversation({ id: 'lost-stream', participants: [{ type: 'agent', id: 'example-agent' }] });
      conv.messages = [makeMessage({ id: 'response', role: 'assistant', isFinal: false })];
      const cancelStream = jest.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      const client = { abort: jest.fn() };
      const streamAdapter = { canRecoverOnRefresh: false, cancelStream } as unknown as StreamAdapter;
      useChatStore.setState({ conversations: [conv], isStreaming: true,
        streamingConversations: new Map([[conv.id, { conversationId: conv.id, messageId: 'response', client,
          streamAdapter, disconnected: true, runId: 'run-a', stopError: 'Unconfirmed' }]]) });
      for (const accepted of [false, true]) {
        useChatStore.getState().cancelConversationRequest(conv.id);
        await Promise.resolve();
        await Promise.resolve();
        expect(cancelStream).toHaveBeenLastCalledWith(conv.id, 'example-agent', 'run-a');
        expect(useChatStore.getState().streamingConversations.has(conv.id)).toBe(!accepted);
      }
      expect(client.abort).toHaveBeenCalledTimes(1);
    });

    it('cancels a run the server admits after Stop when the fetch honours abort', async () => {
      const conv = makeConversation({ id: 'late-admission', participants: [{ type: 'agent', id: 'late-agent' }] });
      conv.messages = [makeMessage({ id: 'late-response', role: 'assistant', content: '', isFinal: false })];
      const adapter = new AGUIStreamAdapter();
      const cancelBodies: Array<Record<string, unknown>> = [];
      let admit: () => void = () => {};
      const admitted = new Promise<void>((resolve) => { admit = resolve; });
      const runHeaders = { get: (key: string) => (key.toLowerCase() === 'x-harness-run-id' ? 'run-late' : null) };
      const fetchMock = jest.fn((url: string, init?: RequestInit) => {
        if (String(url).endsWith('/cancel')) {
          cancelBodies.push(JSON.parse(String(init?.body ?? '{}')));
          return Promise.resolve({ ok: true, json: async () => ({ cancelled: true }) });
        }
        // The stream request answers only when the test releases it, and honours
        // the abort signal the way a real fetch does.
        return new Promise((resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          });
          // The admitted run reports its cancellation and ends there.
          void admitted.then(() => resolve({ ok: true, headers: runHeaders, body: sseBody('event: RUN_FINISHED\ndata: {"outcome":"cancelled"}\n\n') }));
        });
      });
      const originalFetch = global.fetch;
      global.fetch = fetchMock as unknown as typeof fetch;
      try {
        const stream = adapter.streamMessage({ conversationId: conv.id, agentId: 'late-agent', message: 'Example' }, {});
        useChatStore.setState({ conversations: [conv], activeConversationId: conv.id, isStreaming: true,
          streamingConversations: new Map([[conv.id, { conversationId: conv.id, messageId: 'late-response',
            client: { abort: () => adapter.abort() }, streamAdapter: adapter }]]) });

        useChatStore.getState().cancelConversationRequest(conv.id);
        await Promise.resolve();
        // Stop arrived before admission: there is nothing to cancel yet, and the
        // request has to stay open or the run id would never arrive.
        expect(cancelBodies).toHaveLength(0);

        admit();
        // The suite runs on fake timers, so drain the admission and cancel
        // round trips with microtasks.
        for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
        // The server admitted the run, so the fence cancels it instead of letting
        // it execute with no client attached, and the client keeps following the
        // run until it ends rather than detaching on acceptance.
        expect(cancelBodies).toHaveLength(1);
        expect(cancelBodies[0]).toMatchObject({ conversation_id: conv.id, agent_id: 'late-agent', run_id: 'run-late' });
        await stream;
      } finally {
        global.fetch = originalFetch;
      }
    });

    it('does not save to MongoDB after cancelling (server-side persistence handles it)', async () => {
      const conv = makeConversation({ id: 'cancel-save-test' });
      const msg = makeMessage({
        id: 'cancel-msg',
        role: 'assistant',
        content: 'partial response...',
        isFinal: false,
      });
      conv.messages = [msg];

      const mockClient = { abort: jest.fn() };

      useChatStore.setState({
        conversations: [conv],
        activeConversationId: 'cancel-save-test',
        streamingConversations: new Map([
          ['cancel-save-test', {
            conversationId: 'cancel-save-test',
            messageId: 'cancel-msg',
            client: mockClient as unknown,
          }],
        ]),
        isStreaming: true,
      });

      // Cancel the conversation
      useChatStore.getState().cancelConversationRequest('cancel-save-test');

      // Should have aborted the client
      expect(mockClient.abort).toHaveBeenCalled();

      // Streaming should be stopped
      expect(useChatStore.getState().isStreaming).toBe(false);
      expect(useChatStore.getState().streamingConversations.size).toBe(0);

      // Save is triggered for the cancelled message (persistence of cancellation state)
      jest.advanceTimersByTime(600);
      await jest.runAllTimersAsync();

      expect(mockApiClient.addMessage).toHaveBeenCalled();
    });

    it('marks the streaming message as cancelled with isFinal=true', () => {
      const conv = makeConversation({ id: 'cancel-mark-test' });
      const msg = makeMessage({
        id: 'mark-msg',
        role: 'assistant',
        content: 'working on it...',
        isFinal: false,
      });
      conv.messages = [msg];

      const mockClient = { abort: jest.fn() };

      useChatStore.setState({
        conversations: [conv],
        activeConversationId: 'cancel-mark-test',
        streamingConversations: new Map([
          ['cancel-mark-test', {
            conversationId: 'cancel-mark-test',
            messageId: 'mark-msg',
            client: mockClient as unknown,
          }],
        ]),
        isStreaming: true,
      });

      useChatStore.getState().cancelConversationRequest('cancel-mark-test');

      const updated = useChatStore.getState().conversations.find(c => c.id === 'cancel-mark-test');
      const updatedMsg = updated!.messages.find(m => m.id === 'mark-msg');
      expect(updatedMsg!.isFinal).toBe(true);
      expect(updatedMsg!.content).toContain('Request cancelled');
    });

    it('does nothing when conversation is not streaming', () => {
      const conv = makeConversation({ id: 'not-streaming' });
      useChatStore.setState({
        conversations: [conv],
        activeConversationId: 'not-streaming',
      });

      // Should not throw
      useChatStore.getState().cancelConversationRequest('not-streaming');

      // No save triggered
      jest.advanceTimersByTime(1000);
      expect(mockApiClient.addMessage).not.toHaveBeenCalled();
    });
  });

  // --------------------------------------------------------------------------
  // evictOldMessageContent
  // --------------------------------------------------------------------------

  describe('evictOldMessageContent', () => {
    it('truncates content to 80-char preview for evicted messages', () => {
      const longContent = 'A'.repeat(500);
      const conv = makeConversation({ id: 'evict-test' });
      conv.messages = [
        makeMessage({ id: 'old-msg', content: longContent, role: 'assistant' }),
        makeMessage({ id: 'recent-msg', content: 'Keep this', role: 'user' }),
      ];
      useChatStore.setState({ conversations: [conv] });

      useChatStore.getState().evictOldMessageContent('evict-test', ['old-msg']);

      const updated = useChatStore.getState().conversations.find(c => c.id === 'evict-test');
      expect(updated!.messages[0].content).toHaveLength(80);
      expect(updated!.messages[0].content).toBe('A'.repeat(80));
      // Recent message should be untouched
      expect(updated!.messages[1].content).toBe('Keep this');
    });

    it('clears rawStreamContent from evicted messages', () => {
      const conv = makeConversation({ id: 'raw-evict' });
      conv.messages = [
        makeMessage({
          id: 'stream-msg',
          content: 'Streamed content',
          rawStreamContent: 'Very long raw stream data...',
          role: 'assistant',
        }),
      ];
      useChatStore.setState({ conversations: [conv] });

      useChatStore.getState().evictOldMessageContent('raw-evict', ['stream-msg']);

      const updated = useChatStore.getState().conversations.find(c => c.id === 'raw-evict');
      expect(updated!.messages[0].rawStreamContent).toBeUndefined();
    });

    it('clears stream events from evicted messages', () => {
      const conv = makeConversation({ id: 'events-evict' });
      conv.messages = [
        makeMessage({
          id: 'msg-with-events',
          content: 'Old answer',
          role: 'assistant',
        }),
      ];
      useChatStore.setState({ conversations: [conv] });

      useChatStore.getState().evictOldMessageContent('events-evict', ['msg-with-events']);

      const updated = useChatStore.getState().conversations.find(c => c.id === 'events-evict');
      expect(updated!.messages[0].streamEvents).toBeUndefined();
    });

    it('does nothing when messageIdsToEvict is empty', () => {
      const conv = makeConversation({ id: 'no-evict' });
      const originalContent = 'Keep this content intact';
      conv.messages = [
        makeMessage({ id: 'safe-msg', content: originalContent }),
      ];
      useChatStore.setState({ conversations: [conv] });

      useChatStore.getState().evictOldMessageContent('no-evict', []);

      const updated = useChatStore.getState().conversations.find(c => c.id === 'no-evict');
      expect(updated!.messages[0].content).toBe(originalContent);
    });

    it('only evicts specified messages, leaving others untouched', () => {
      const conv = makeConversation({ id: 'selective-evict' });
      conv.messages = [
        makeMessage({ id: 'evict-me', content: 'X'.repeat(200), role: 'assistant' }),
        makeMessage({ id: 'keep-me', content: 'Y'.repeat(200), role: 'user' }),
        makeMessage({ id: 'also-evict', content: 'Z'.repeat(200), role: 'assistant' }),
      ];
      useChatStore.setState({ conversations: [conv] });

      useChatStore.getState().evictOldMessageContent('selective-evict', ['evict-me', 'also-evict']);

      const updated = useChatStore.getState().conversations.find(c => c.id === 'selective-evict');
      // Evicted messages should be truncated
      expect(updated!.messages[0].content).toHaveLength(80);
      expect(updated!.messages[2].content).toHaveLength(80);
      // Kept message should be untouched
      expect(updated!.messages[1].content).toHaveLength(200);
    });

    it('does not affect other conversations', () => {
      const conv1 = makeConversation({ id: 'target-conv' });
      conv1.messages = [
        makeMessage({ id: 'target-msg', content: 'T'.repeat(200) }),
      ];
      const conv2 = makeConversation({ id: 'other-conv' });
      conv2.messages = [
        makeMessage({ id: 'other-msg', content: 'O'.repeat(200) }),
      ];
      useChatStore.setState({ conversations: [conv1, conv2] });

      useChatStore.getState().evictOldMessageContent('target-conv', ['target-msg']);

      const updated1 = useChatStore.getState().conversations.find(c => c.id === 'target-conv');
      const updated2 = useChatStore.getState().conversations.find(c => c.id === 'other-conv');
      expect(updated1!.messages[0].content).toHaveLength(80);
      expect(updated2!.messages[0].content).toHaveLength(200); // Untouched
    });

    it('handles messages with short content gracefully (no truncation needed)', () => {
      const conv = makeConversation({ id: 'short-content' });
      conv.messages = [
        makeMessage({ id: 'short-msg', content: 'Short', role: 'assistant' }),
      ];
      useChatStore.setState({ conversations: [conv] });

      useChatStore.getState().evictOldMessageContent('short-content', ['short-msg']);

      const updated = useChatStore.getState().conversations.find(c => c.id === 'short-content');
      // Content shorter than 80 chars should remain as-is (slice returns full string)
      expect(updated!.messages[0].content).toBe('Short');
      expect(updated!.messages[0].streamEvents).toBeUndefined();
    });

    it('handles non-existent message IDs gracefully (no crash)', () => {
      const conv = makeConversation({ id: 'ghost-ids' });
      conv.messages = [
        makeMessage({ id: 'real-msg', content: 'R'.repeat(200) }),
      ];
      useChatStore.setState({ conversations: [conv] });

      // Should not throw
      useChatStore.getState().evictOldMessageContent('ghost-ids', ['nonexistent-1', 'nonexistent-2']);

      // Existing message should be untouched
      const updated = useChatStore.getState().conversations.find(c => c.id === 'ghost-ids');
      expect(updated!.messages[0].content).toHaveLength(200);
    });

    it('handles non-existent conversation gracefully (no crash)', () => {
      const conv = makeConversation({ id: 'exists' });
      conv.messages = [makeMessage({ id: 'msg-1', content: 'data' })];
      useChatStore.setState({ conversations: [conv] });

      // Should not throw — conversation doesn't match
      useChatStore.getState().evictOldMessageContent('doesnt-exist', ['msg-1']);

      // Existing conversation should be untouched
      const updated = useChatStore.getState().conversations.find(c => c.id === 'exists');
      expect(updated!.messages[0].content).toBe('data');
    });
  });

  // --------------------------------------------------------------------------
  // Unviewed Conversations — state management
  // --------------------------------------------------------------------------

  describe('unviewedConversations', () => {
    it('starts with empty unviewed set', () => {
      expect(useChatStore.getState().unviewedConversations.size).toBe(0);
    });

    it('markConversationUnviewed adds conversation to the set', () => {
      useChatStore.getState().markConversationUnviewed('conv-a');

      expect(useChatStore.getState().hasUnviewedMessages('conv-a')).toBe(true);
      expect(useChatStore.getState().unviewedConversations.size).toBe(1);
    });

    it('markConversationUnviewed is idempotent', () => {
      useChatStore.getState().markConversationUnviewed('conv-a');
      useChatStore.getState().markConversationUnviewed('conv-a');

      expect(useChatStore.getState().unviewedConversations.size).toBe(1);
    });

    it('clearConversationUnviewed removes conversation from the set', () => {
      useChatStore.getState().markConversationUnviewed('conv-a');
      useChatStore.getState().markConversationUnviewed('conv-b');

      useChatStore.getState().clearConversationUnviewed('conv-a');

      expect(useChatStore.getState().hasUnviewedMessages('conv-a')).toBe(false);
      expect(useChatStore.getState().hasUnviewedMessages('conv-b')).toBe(true);
      expect(useChatStore.getState().unviewedConversations.size).toBe(1);
    });

    it('clearConversationUnviewed is safe for non-existent IDs', () => {
      useChatStore.getState().clearConversationUnviewed('nonexistent');

      expect(useChatStore.getState().unviewedConversations.size).toBe(0);
    });

    it('hasUnviewedMessages returns false for unknown conversations', () => {
      expect(useChatStore.getState().hasUnviewedMessages('unknown')).toBe(false);
    });

    it('tracks multiple unviewed conversations independently', () => {
      useChatStore.getState().markConversationUnviewed('conv-1');
      useChatStore.getState().markConversationUnviewed('conv-2');
      useChatStore.getState().markConversationUnviewed('conv-3');

      expect(useChatStore.getState().unviewedConversations.size).toBe(3);

      useChatStore.getState().clearConversationUnviewed('conv-2');

      expect(useChatStore.getState().hasUnviewedMessages('conv-1')).toBe(true);
      expect(useChatStore.getState().hasUnviewedMessages('conv-2')).toBe(false);
      expect(useChatStore.getState().hasUnviewedMessages('conv-3')).toBe(true);
    });
  });

  // --------------------------------------------------------------------------
  // setActiveConversation — clears unviewed flag
  // --------------------------------------------------------------------------

  describe('setActiveConversation — unviewed clearing', () => {
    it('clears unviewed flag when navigating to an unviewed conversation', () => {
      useChatStore.getState().markConversationUnviewed('conv-target');
      useChatStore.getState().markConversationUnviewed('conv-other');

      useChatStore.getState().setActiveConversation('conv-target');

      expect(useChatStore.getState().hasUnviewedMessages('conv-target')).toBe(false);
      expect(useChatStore.getState().hasUnviewedMessages('conv-other')).toBe(true);
      expect(useChatStore.getState().activeConversationId).toBe('conv-target');
    });

    it('does not add to unviewed set when navigating to a viewed conversation', () => {
      useChatStore.getState().setActiveConversation('conv-normal');

      expect(useChatStore.getState().hasUnviewedMessages('conv-normal')).toBe(false);
      expect(useChatStore.getState().unviewedConversations.size).toBe(0);
    });

    it('preserves other unviewed conversations when clearing one', () => {
      useChatStore.getState().markConversationUnviewed('conv-a');
      useChatStore.getState().markConversationUnviewed('conv-b');
      useChatStore.getState().markConversationUnviewed('conv-c');

      useChatStore.getState().setActiveConversation('conv-b');

      expect(useChatStore.getState().unviewedConversations.size).toBe(2);
      expect(useChatStore.getState().hasUnviewedMessages('conv-a')).toBe(true);
      expect(useChatStore.getState().hasUnviewedMessages('conv-b')).toBe(false);
      expect(useChatStore.getState().hasUnviewedMessages('conv-c')).toBe(true);
    });
  });

  // --------------------------------------------------------------------------
  // setConversationStreaming — marks unviewed on stream end
  // --------------------------------------------------------------------------

  describe('setConversationStreaming — unviewed marking', () => {
    it('marks conversation as unviewed when streaming ends on a non-active conversation', () => {
      const conv1 = makeConversation({ id: 'bg-conv' });
      const conv2 = makeConversation({ id: 'active-conv' });
      conv1.messages = [makeMessage({ id: 'bg-msg', content: 'background' })];

      useChatStore.setState({
        conversations: [conv1, conv2],
        activeConversationId: 'active-conv',
      });

      // Start streaming on background conversation
      useChatStore.getState().setConversationStreaming('bg-conv', {
        conversationId: 'bg-conv',
        messageId: 'bg-msg',
        client: {} as unknown,
      });

      // Stop streaming — should mark as unviewed since user is on a different conversation
      useChatStore.getState().setConversationStreaming('bg-conv', null);

      expect(useChatStore.getState().hasUnviewedMessages('bg-conv')).toBe(true);
    });

    it('does NOT mark conversation as unviewed when streaming ends on the active conversation', () => {
      const conv = makeConversation({ id: 'active-stream' });
      conv.messages = [makeMessage({ id: 'active-msg', content: 'active' })];

      useChatStore.setState({
        conversations: [conv],
        activeConversationId: 'active-stream',
      });

      // Start and stop streaming on the active conversation
      useChatStore.getState().setConversationStreaming('active-stream', {
        conversationId: 'active-stream',
        messageId: 'active-msg',
        client: {} as unknown,
      });
      useChatStore.getState().setConversationStreaming('active-stream', null);

      expect(useChatStore.getState().hasUnviewedMessages('active-stream')).toBe(false);
    });

    it('does NOT mark as unviewed when streaming starts (only on stop)', () => {
      const conv = makeConversation({ id: 'start-only' });

      useChatStore.setState({
        conversations: [conv],
        activeConversationId: 'other-conv',
      });

      // Start streaming on a non-active conversation
      useChatStore.getState().setConversationStreaming('start-only', {
        conversationId: 'start-only',
        messageId: 'msg-1',
        client: {} as unknown,
      });

      expect(useChatStore.getState().hasUnviewedMessages('start-only')).toBe(false);
    });

    it('full lifecycle: live → unviewed → cleared on navigation', () => {
      const conv1 = makeConversation({ id: 'lifecycle-conv' });
      const conv2 = makeConversation({ id: 'user-conv' });
      conv1.messages = [makeMessage({ id: 'lc-msg', content: 'lifecycle' })];

      useChatStore.setState({
        conversations: [conv1, conv2],
        activeConversationId: 'user-conv',
      });

      // Phase 1: Start streaming (live)
      useChatStore.getState().setConversationStreaming('lifecycle-conv', {
        conversationId: 'lifecycle-conv',
        messageId: 'lc-msg',
        client: {} as unknown,
      });
      expect(useChatStore.getState().isConversationStreaming('lifecycle-conv')).toBe(true);
      expect(useChatStore.getState().hasUnviewedMessages('lifecycle-conv')).toBe(false);

      // Phase 2: Stop streaming (becomes unviewed because user is on user-conv)
      useChatStore.getState().setConversationStreaming('lifecycle-conv', null);
      expect(useChatStore.getState().isConversationStreaming('lifecycle-conv')).toBe(false);
      expect(useChatStore.getState().hasUnviewedMessages('lifecycle-conv')).toBe(true);

      // Phase 3: User navigates to the conversation (unviewed is cleared)
      useChatStore.getState().setActiveConversation('lifecycle-conv');
      expect(useChatStore.getState().hasUnviewedMessages('lifecycle-conv')).toBe(false);
      expect(useChatStore.getState().activeConversationId).toBe('lifecycle-conv');
    });

    it('handles multiple background conversations completing independently', () => {
      const conv1 = makeConversation({ id: 'bg-1' });
      const conv2 = makeConversation({ id: 'bg-2' });
      const conv3 = makeConversation({ id: 'user-active' });
      conv1.messages = [makeMessage({ id: 'msg-bg1', content: 'bg1' })];
      conv2.messages = [makeMessage({ id: 'msg-bg2', content: 'bg2' })];

      useChatStore.setState({
        conversations: [conv1, conv2, conv3],
        activeConversationId: 'user-active',
      });

      // Start streaming on both background conversations
      useChatStore.getState().setConversationStreaming('bg-1', {
        conversationId: 'bg-1', messageId: 'msg-bg1', client: {} as unknown,
      });
      useChatStore.getState().setConversationStreaming('bg-2', {
        conversationId: 'bg-2', messageId: 'msg-bg2', client: {} as unknown,
      });

      // bg-1 finishes first
      useChatStore.getState().setConversationStreaming('bg-1', null);
      expect(useChatStore.getState().hasUnviewedMessages('bg-1')).toBe(true);
      expect(useChatStore.getState().hasUnviewedMessages('bg-2')).toBe(false);

      // User views bg-1
      useChatStore.getState().setActiveConversation('bg-1');
      expect(useChatStore.getState().hasUnviewedMessages('bg-1')).toBe(false);

      // bg-2 finishes
      useChatStore.getState().setConversationStreaming('bg-2', null);
      expect(useChatStore.getState().hasUnviewedMessages('bg-2')).toBe(true);
      expect(useChatStore.getState().hasUnviewedMessages('bg-1')).toBe(false);
    });
  });

  // --------------------------------------------------------------------------
  // isConversationStreaming — live status indicator
  // --------------------------------------------------------------------------

  describe('isConversationStreaming — live status', () => {
    it('returns true when conversation is actively streaming', () => {
      const conv = makeConversation({ id: 'stream-check' });
      useChatStore.setState({ conversations: [conv] });

      useChatStore.getState().setConversationStreaming('stream-check', {
        conversationId: 'stream-check',
        messageId: 'msg-1',
        client: {} as unknown,
      });

      expect(useChatStore.getState().isConversationStreaming('stream-check')).toBe(true);
    });

    it('returns false when conversation is not streaming', () => {
      expect(useChatStore.getState().isConversationStreaming('not-streaming')).toBe(false);
    });

    it('returns false after streaming stops', () => {
      const conv = makeConversation({ id: 'was-streaming' });
      conv.messages = [makeMessage({ id: 'msg-ws', content: 'done' })];
      useChatStore.setState({ conversations: [conv] });

      useChatStore.getState().setConversationStreaming('was-streaming', {
        conversationId: 'was-streaming',
        messageId: 'msg-ws',
        client: {} as unknown,
      });
      useChatStore.getState().setConversationStreaming('was-streaming', null);

      expect(useChatStore.getState().isConversationStreaming('was-streaming')).toBe(false);
    });

    it('tracks multiple streaming conversations independently', () => {
      const conv1 = makeConversation({ id: 'multi-1' });
      const conv2 = makeConversation({ id: 'multi-2' });
      conv1.messages = [makeMessage({ id: 'msg-m1' })];
      conv2.messages = [makeMessage({ id: 'msg-m2' })];

      useChatStore.setState({ conversations: [conv1, conv2] });

      useChatStore.getState().setConversationStreaming('multi-1', {
        conversationId: 'multi-1', messageId: 'msg-m1', client: {} as unknown,
      });
      useChatStore.getState().setConversationStreaming('multi-2', {
        conversationId: 'multi-2', messageId: 'msg-m2', client: {} as unknown,
      });

      expect(useChatStore.getState().isConversationStreaming('multi-1')).toBe(true);
      expect(useChatStore.getState().isConversationStreaming('multi-2')).toBe(true);

      useChatStore.getState().setConversationStreaming('multi-1', null);

      expect(useChatStore.getState().isConversationStreaming('multi-1')).toBe(false);
      expect(useChatStore.getState().isConversationStreaming('multi-2')).toBe(true);
    });

    it('updates global isStreaming based on any active streams', () => {
      const conv1 = makeConversation({ id: 'global-1' });
      const conv2 = makeConversation({ id: 'global-2' });
      conv1.messages = [makeMessage({ id: 'msg-g1' })];
      conv2.messages = [makeMessage({ id: 'msg-g2' })];
      useChatStore.setState({ conversations: [conv1, conv2] });

      expect(useChatStore.getState().isStreaming).toBe(false);

      useChatStore.getState().setConversationStreaming('global-1', {
        conversationId: 'global-1', messageId: 'msg-g1', client: {} as unknown,
      });
      expect(useChatStore.getState().isStreaming).toBe(true);

      useChatStore.getState().setConversationStreaming('global-2', {
        conversationId: 'global-2', messageId: 'msg-g2', client: {} as unknown,
      });
      expect(useChatStore.getState().isStreaming).toBe(true);

      useChatStore.getState().setConversationStreaming('global-1', null);
      expect(useChatStore.getState().isStreaming).toBe(true);

      useChatStore.getState().setConversationStreaming('global-2', null);
      expect(useChatStore.getState().isStreaming).toBe(false);
    });
  });

  // --------------------------------------------------------------------------
  // inputRequiredConversations — CRUD
  // --------------------------------------------------------------------------

  describe('inputRequiredConversations', () => {
    it('starts with empty input-required set', () => {
      expect(useChatStore.getState().inputRequiredConversations.size).toBe(0);
    });

    it('markConversationInputRequired adds conversation to the set', () => {
      useChatStore.getState().markConversationInputRequired('conv-a');

      expect(useChatStore.getState().isConversationInputRequired('conv-a')).toBe(true);
      expect(useChatStore.getState().inputRequiredConversations.size).toBe(1);
    });

    it('markConversationInputRequired is idempotent', () => {
      useChatStore.getState().markConversationInputRequired('conv-a');
      useChatStore.getState().markConversationInputRequired('conv-a');

      expect(useChatStore.getState().inputRequiredConversations.size).toBe(1);
    });

    it('clearConversationInputRequired removes conversation from the set', () => {
      useChatStore.getState().markConversationInputRequired('conv-a');
      useChatStore.getState().markConversationInputRequired('conv-b');

      useChatStore.getState().clearConversationInputRequired('conv-a');

      expect(useChatStore.getState().isConversationInputRequired('conv-a')).toBe(false);
      expect(useChatStore.getState().isConversationInputRequired('conv-b')).toBe(true);
    });

    it('clearConversationInputRequired is safe for non-existent IDs', () => {
      useChatStore.getState().clearConversationInputRequired('nonexistent');

      expect(useChatStore.getState().inputRequiredConversations.size).toBe(0);
    });

    it('isConversationInputRequired returns false for unknown conversations', () => {
      expect(useChatStore.getState().isConversationInputRequired('unknown')).toBe(false);
    });

    it('tracks multiple input-required conversations independently', () => {
      useChatStore.getState().markConversationInputRequired('conv-1');
      useChatStore.getState().markConversationInputRequired('conv-2');
      useChatStore.getState().markConversationInputRequired('conv-3');

      expect(useChatStore.getState().inputRequiredConversations.size).toBe(3);

      useChatStore.getState().clearConversationInputRequired('conv-2');

      expect(useChatStore.getState().isConversationInputRequired('conv-1')).toBe(true);
      expect(useChatStore.getState().isConversationInputRequired('conv-2')).toBe(false);
      expect(useChatStore.getState().isConversationInputRequired('conv-3')).toBe(true);
    });
  });

  // --------------------------------------------------------------------------
  // setActiveConversation — clears input-required flag
  // --------------------------------------------------------------------------

  describe('setActiveConversation — input-required clearing', () => {
    it('clears input-required flag when navigating to a conversation', () => {
      useChatStore.getState().markConversationInputRequired('conv-target');
      useChatStore.getState().markConversationInputRequired('conv-other');

      useChatStore.getState().setActiveConversation('conv-target');

      expect(useChatStore.getState().isConversationInputRequired('conv-target')).toBe(false);
      expect(useChatStore.getState().isConversationInputRequired('conv-other')).toBe(true);
    });

    it('clears both unviewed and input-required when navigating', () => {
      useChatStore.getState().markConversationUnviewed('conv-a');
      useChatStore.getState().markConversationInputRequired('conv-a');

      useChatStore.getState().setActiveConversation('conv-a');

      expect(useChatStore.getState().hasUnviewedMessages('conv-a')).toBe(false);
      expect(useChatStore.getState().isConversationInputRequired('conv-a')).toBe(false);
    });
  });

  // --------------------------------------------------------------------------
  // setConversationStreaming — clears input-required on resume
  // --------------------------------------------------------------------------

  describe('setConversationStreaming — input-required clearing', () => {
    it('clears input-required when streaming starts (user submitted input)', () => {
      useChatStore.getState().markConversationInputRequired('conv-hitl');

      const conv = makeConversation({ id: 'conv-hitl' });
      conv.messages = [makeMessage({ id: 'msg-1', content: 'test' })];
      useChatStore.setState({ conversations: [conv] });

      useChatStore.getState().setConversationStreaming('conv-hitl', {
        conversationId: 'conv-hitl',
        messageId: 'msg-1',
        client: {} as unknown,
      });

      expect(useChatStore.getState().isConversationInputRequired('conv-hitl')).toBe(false);
    });

    it('does NOT clear input-required for other conversations when one resumes', () => {
      useChatStore.getState().markConversationInputRequired('conv-a');
      useChatStore.getState().markConversationInputRequired('conv-b');

      const convA = makeConversation({ id: 'conv-a' });
      convA.messages = [makeMessage({ id: 'msg-a', content: 'test' })];
      useChatStore.setState({ conversations: [convA] });

      useChatStore.getState().setConversationStreaming('conv-a', {
        conversationId: 'conv-a',
        messageId: 'msg-a',
        client: {} as unknown,
      });

      expect(useChatStore.getState().isConversationInputRequired('conv-a')).toBe(false);
      expect(useChatStore.getState().isConversationInputRequired('conv-b')).toBe(true);
    });
  });

});

it("recovers a structured rejection after an older API drops execution_error_code", async () => {
  const conv = makeConversation({ id: "legacy-rejection", agent_id: "example" });
  conv.messages = [makeMessage({ id: "rejected", role: "assistant", content: "Choose a readable file.", isFinal: true, turnStatus: "interrupted", error: "ATTACHMENT_REJECTED" })];
  useChatStore.setState({ conversations: [conv], activeConversationId: conv.id, streamingConversations: new Map() });
  await useChatStore.getState().saveMessagesToServer(conv.id);
  const artifacts = mockApiClient.addMessage.mock.calls.at(-1)?.[1].artifacts;
  expect(artifacts).toEqual([{ type: "validation", name: "ATTACHMENT_REJECTED", data: {} }]);
  mockApiClient.getMessages.mockResolvedValueOnce({ items: [{ _id: "saved", message_id: "rejected", conversation_id: conv.id, role: "assistant", content: "Choose a readable file.", created_at: new Date(), metadata: { is_final: true, turn_status: "interrupted" }, artifacts }], total: 1, page: 1, page_size: 100, has_more: false } as never);
  useChatStore.setState({ conversations: [{ ...conv, messages: [] }], loadingConversations: new Set() } as never);
  await useChatStore.getState().loadMessagesFromServer(conv.id, { force: true });
  expect(useChatStore.getState().getActiveConversation()?.messages[0].error).toBe("ATTACHMENT_REJECTED");
});

it.each(["HARNESS_AGENT_NOT_READY", "ATTACHMENT_REJECTED"])("persists and reloads the rejection code %s", async (code) => {
  const conv = makeConversation({ id: "readiness-chat", agent_id: "example" });
  conv.messages = [makeMessage({ id: "readiness-message", role: "assistant", content: "Nothing was executed.", isFinal: true, turnStatus: "interrupted", error: code })];
  useChatStore.setState({ conversations: [conv], activeConversationId: conv.id, streamingConversations: new Map() });
  await useChatStore.getState().saveMessagesToServer(conv.id);
  expect(mockApiClient.addMessage).toHaveBeenCalledWith(conv.id, expect.objectContaining({ metadata: expect.objectContaining({ execution_error_code: code }) }));
  mockApiClient.getMessages.mockResolvedValueOnce({ items: [{ _id: "saved", message_id: "readiness-message", conversation_id: conv.id, role: "assistant", content: "Nothing was executed.", created_at: new Date(), metadata: { is_final: true, turn_status: "interrupted", execution_error_code: code } }], total: 1, page: 1, page_size: 100, has_more: false } as never);
  useChatStore.setState({ conversations: [{ ...conv, messages: [] }], loadingConversations: new Set() } as never);
  await useChatStore.getState().loadMessagesFromServer(conv.id, { force: true });
  expect(useChatStore.getState().getActiveConversation()?.messages[0].error).toBe(code);
});


it("saves a rejected admission before a queued turn can replace the current turn", async () => {
  jest.useFakeTimers();
  try {
    resetStore();
    mockApiClient.addMessage.mockClear();
    const conv = makeConversation({ id: "queued-readiness", agent_id: "example" });
    conv.messages = [
      makeMessage({ id: "rejected-user", turnId: "rejected", role: "user" }),
      makeMessage({ id: "rejected-assistant", turnId: "rejected", role: "assistant", content: "Nothing was executed.", isFinal: true, error: "HARNESS_AGENT_NOT_READY" }),
    ];
    useChatStore.setState({ conversations: [conv], activeConversationId: conv.id });
    useChatStore.getState().setConversationStreaming(conv.id, null);
    const current = useChatStore.getState().conversations[0];
    useChatStore.setState({ conversations: [{ ...current, messages: [...current.messages,
      makeMessage({ id: "queued-user", turnId: "queued", role: "user" }),
      makeMessage({ id: "queued-assistant", turnId: "queued", role: "assistant", content: "New turn", isFinal: false }),
    ] }] });
    await jest.advanceTimersByTimeAsync(500);
    expect(mockApiClient.addMessage).toHaveBeenCalledWith(conv.id, expect.objectContaining({
      message_id: "rejected-assistant", metadata: expect.objectContaining({ execution_error_code: "HARNESS_AGENT_NOT_READY", turn_id: "rejected" }),
    }));
    expect(mockApiClient.addMessage.mock.calls.map(([, message]) => message.message_id)).toEqual(["rejected-user", "rejected-assistant"]);
  } finally { jest.useRealTimers(); }
});
