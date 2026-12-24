import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { setPendingFirstMessage } from "@/lib/pending-first-message";
import type { StreamCallbacks, StreamParams } from "@/lib/streaming/callbacks";
import { apiClient, APIClientError } from "@/lib/api-client";
import type { useChatStore } from "@/store/chat-store";
import type { ExternalChatActivity } from "@/store/chat-store";
import type { ChatMessage, Conversation } from "@/types/a2a";
import { ChatPanel } from "../DynamicAgentChatPanel";

let mockConversation: Conversation;
let mockStreaming = false;
type StreamRegistration = Parameters<ReturnType<typeof useChatStore.getState>["setConversationStreaming"]>[1];
const mockPush = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }));
const mockToast = jest.fn();
const mockSignIn = jest.fn();
const mockStreamMessage = jest.fn(async (_params: unknown, callbacks: StreamCallbacks) => { callbacks.onDone?.(); });
const mockResumeStream = jest.fn(async (_params: StreamParams, callbacks: StreamCallbacks) => { callbacks.onDone?.(); });
const mockRecoverRun = jest.fn(async (_run: string, callbacks: StreamCallbacks) => { callbacks.onContent?.("Recovered final answer", []); callbacks.onDone?.(); });
const mockChatState = {
  activeConversationId: "chat-1",
  getActiveConversation: () => mockConversation,
  get conversations() { return [mockConversation]; },
  isConversationStreaming: () => mockStreaming,
  streamingConversations: new Map(),
  consumePendingMessage: () => null,
  truncateConversationFromMessage: jest.fn(() => { mockConversation.messages = []; }),
  clearConversationInputRequired: jest.fn(),
  addMessage: jest.fn((_conversationId: string, value: Omit<ChatMessage, "id" | "timestamp">, turnId?: string) => {
    const id = `new-message-${mockConversation.messages.length}`;
    mockConversation.messages.push(message(id, value.role as "user" | "assistant", value.content, { ...value, turnId }));
    return id;
  }),
  updateMessage: jest.fn((_conversationId: string, id: string, updates: Partial<ChatMessage>) => {
    const target = mockConversation.messages.find((item) => item.id === id);
    if (target) Object.assign(target, updates);
  }),
  appendToMessage: jest.fn(),
  addStreamEvent: jest.fn(),
  clearStreamEvents: jest.fn(),
  setConversationStreaming: jest.fn((id: string, registration: StreamRegistration): void => {
    if (registration) mockChatState.streamingConversations.set(id, registration);
    else mockChatState.streamingConversations.delete(id);
  }),
  saveMessagesToServer: jest.fn().mockResolvedValue(undefined),
  cancelConversationRequest: jest.fn(),
  loadMessagesFromServer: jest.fn(),
  externalActivity: {} as Record<string, ExternalChatActivity>,
  contextUsageByConversation: {},
  messageHistory: {},
  setContextUsage: jest.fn(),
  loadOlderMessagesFromServer: jest.fn().mockResolvedValue(undefined),
  createConversation: jest.fn().mockResolvedValue("new-chat"),
};

jest.mock("@/store/chat-store", () => ({
  useChatStore: Object.assign(
    (selector?: (state: typeof mockChatState) => unknown) => selector ? selector(mockChatState) : mockChatState,
    { getState: () => mockChatState },
  ),
}));
jest.mock("@/store/feature-flag-store", () => ({
  useFeatureFlagStore: (selector: (state: unknown) => unknown) => selector({
    flags: { autoScroll: false }, initialize: jest.fn(),
  }),
}));
jest.mock("next-auth/react", () => ({ useSession: () => ({ data: null }), signIn: (...args: unknown[]) => mockSignIn(...args) }));
jest.mock("@/components/ui/toast", () => ({ useToast: () => ({ toast: mockToast }) }));
jest.mock("@/lib/config", () => ({ getConfig: (key: string) => key === "appName" ? "Test agent" : false }));
jest.mock("@/components/autonomous/api", () => ({
  autonomousApi: { openFollowUpChat: jest.fn(), listFollowUpChats: async () => ({}) },
}));
jest.mock("@/lib/streaming", () => ({
  StreamError: jest.requireActual("@/lib/streaming/stream-error").StreamError,
  createStreamAdapter: () => ({ streamMessage: mockStreamMessage, resumeStream: mockResumeStream, recoverRun: mockRecoverRun, abort: jest.fn() }),
}));
const mockUseAgentTimeline = jest.fn<{ data: object }, [unknown, boolean, unknown]>(() => ({ data: {} }));
jest.mock("@/hooks/useDynamicAgentTimeline", () => ({ useAgentTimeline: (...args: [unknown, boolean, unknown]) => mockUseAgentTimeline(...args) }));
jest.mock("@/components/shared/timeline", () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}));
jest.mock("@/components/dynamic-agents/AgentAvatar", () => ({ AgentAvatar: () => null }));
jest.mock("../DynamicAgentTimeline", () => ({ AgentTimeline: () => null }));
jest.mock("../FeedbackButton", () => ({ FeedbackButton: () => null }));
jest.mock("../useSlashCommands", () => ({ useSlashCommands: () => [] }));
jest.mock("../CustomCallButtons", () => ({ DEFAULT_AGENTS: [] }));

const message = (id: string, role: "user" | "assistant", content: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  role,
  content,
  timestamp: new Date("2026-09-01T10:00:00Z"),
  turnId: id,
  ...extra,
} as ChatMessage);

function setConversation(messages: ChatMessage[], extra: Partial<Conversation> = {}) {
  mockConversation = {
    id: "chat-1",
    title: "Example",
    source: "web",
    messages,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...extra,
  } as Conversation;
}

const lastRequest = () => mockStreamMessage.mock.calls.at(-1)?.[0];
const mockRewind = jest.spyOn(apiClient, "rewindConversation");
const mockAttachment = { mime_type: "text/plain", name: "example.txt", data: "ZXhhbXBsZQ==", size: 7 };

beforeEach(() => {
  jest.clearAllMocks();
  mockStreaming = false;
  mockChatState.streamingConversations.clear();
  mockChatState.externalActivity = {};
  mockChatState.loadMessagesFromServer.mockReset().mockResolvedValue(undefined);
  HTMLElement.prototype.scrollIntoView = jest.fn();
  setConversation([
    message("u1", "user", "first question"),
    message("a1", "assistant", "first answer"),
    message("u2", "user", "second question"),
    message("a2", "assistant", "second answer"),
  ]);
});

describe("input form continuation", () => {
  const fields = [{ field_name: "title", field_type: "text" as const, default_value: "Draft" }];
  const panel = <ChatPanel agentId="example-agent" conversationId="chat-1" />;
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    fetchMock = jest.spyOn(global, "fetch").mockImplementation(async url => ({
      ok: true,
      json: async () => String(url).includes("/interrupt-state")
        ? { has_pending_interrupt: true, interrupt_data: { type: "form_input", interrupt_id: "form-1", prompt: "Enter details", fields } }
        : {},
    } as Response));
  });
  afterEach(() => fetchMock.mockRestore());

  async function sendFollowUp() {
    const composer = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(composer, { target: { value: "Just draft a reply" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    await act(async () => {});
  }

  it.each(["Cancel", "composer"])("tracks dismissal via %s and queues the follow-up until completion", async source => {
    const { promise, resolve } = Promise.withResolvers<void>();
    mockResumeStream.mockImplementationOnce(async (_params, callbacks) => {
      callbacks.onContent?.("Request cancelled", []);
      await promise;
      callbacks.onDone?.();
    });
    const { rerender } = render(panel);
    const cancel = await screen.findByRole("button", { name: "Cancel" });
    if (source === "Cancel") {
      fireEvent.click(cancel);
      mockStreaming = mockChatState.streamingConversations.has("chat-1");
    }
    await sendFollowUp();
    expect(mockResumeStream).toHaveBeenCalledTimes(1);
    const [params] = mockResumeStream.mock.calls[0];
    expect(JSON.parse(params.resumeData!)).toEqual({ type: "form_input", dismissed: true, interrupt_id: "form-1" });
    expect(params).toMatchObject({ agentId: "example-agent", conversationId: "chat-1", turnId: expect.any(String), clientContext: { source: "webui" } });
    expect(mockChatState.streamingConversations.get("chat-1")).toMatchObject({ messageId: params.assistantMessageId });
    const reply = mockConversation.messages.at(-1);
    expect(reply).toMatchObject({ content: "Request cancelled", turnId: params.turnId });
    expect(mockStreamMessage).not.toHaveBeenCalled();
    mockStreaming = true;
    rerender(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    await act(async () => resolve());
    expect(reply).toMatchObject({ isFinal: true, turnStatus: "done" });
    expect(mockChatState.streamingConversations.size).toBe(0);
    mockStreaming = false;
    rerender(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    await waitFor(() => expect(mockStreamMessage).toHaveBeenCalledTimes(1));
    expect(lastRequest()).toMatchObject({ message: "Just draft a reply" });
  });

  it("keeps queued text behind a new interrupt returned by dismissal", async () => {
    mockResumeStream.mockImplementationOnce(async (_params, callbacks) => {
      callbacks.onInputRequired?.("form-2", "Choose another option", fields, "example-agent");
    });
    render(panel);
    await screen.findByText("Enter details");
    await sendFollowUp();
    expect(screen.getByRole("button", { name: "Submit" })).toBeEnabled();
    expect(mockConversation.messages.at(-1)).toMatchObject({ content: "Choose another option", turnStatus: "waiting_for_input" });
    expect(mockStreamMessage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    await waitFor(() => expect(mockStreamMessage).toHaveBeenCalledTimes(1));
    expect(JSON.parse(mockResumeStream.mock.calls[1][0].resumeData!)).toEqual({
      type: "form_input", interrupt_id: "form-2", values: { title: "Draft" },
    });
  });

  it("offers the form again and holds queued text if the resume fails", async () => {
    mockResumeStream.mockImplementationOnce(async (_params, callbacks) => callbacks.onError?.("Resume failed"));
    render(panel);
    await screen.findByText("Enter details");
    await sendFollowUp();
    expect(mockConversation.messages.at(-1)).toMatchObject({ turnStatus: "interrupted", error: "Resume failed" });
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
    expect(mockStreamMessage).not.toHaveBeenCalled();
    expect(mockChatState.streamingConversations.size).toBe(0);
  });
});

describe("Engine run recovery after refresh", () => {
  const status = (data: Record<string, unknown>) => jest.spyOn(global, "fetch").mockResolvedValue({
    ok: true, json: async () => ({ data }),
  } as Response);

  it('restores pending Stop after refresh and records a confirmed stop without an error', async () => {
    setConversation([message('assistant-example', 'assistant', 'partial', { turnId: 'turn-example', isFinal: false })]);
    const fetchMock = status({ runtime: 'harness_engine', status: 'running', run_id: 'run-example', turn_id: 'turn-example', cancellation_requested: true });
    mockRecoverRun.mockImplementationOnce(async (_id, callbacks) => { callbacks.onCancelled?.(); });
    try {
      render(<ChatPanel agentId='example-agent' conversationId='chat-1' />);
      await waitFor(() => expect(mockConversation.messages[0]).toMatchObject({ isFinal: true, turnStatus: 'cancelled' }));
      expect(mockChatState.setConversationStreaming).toHaveBeenCalledWith('chat-1', expect.objectContaining({ stopping: true }));
      expect(mockConversation.messages[0].content).not.toContain('Error');
      expect(mockStreamMessage).not.toHaveBeenCalled();
    } finally { fetchMock.mockRestore(); }
  });

  it('blocks Enter and Cmd+Enter while Stop is pending and preserves the draft', async () => {
    mockStreaming = true;
    mockChatState.streamingConversations.set('chat-1', { stopping: true });
    render(<ChatPanel agentId='example-agent' conversationId='chat-1' />);
    expect(screen.getByRole('button', { name: 'Stopping response' })).toBeDisabled();
    const composer = screen.getByRole('textbox', { name: 'Message' });
    fireEvent.change(composer, { target: { value: 'next question' } });
    fireEvent.keyDown(composer, { key: 'Enter', metaKey: true });
    fireEvent.keyDown(composer, { key: 'Enter' });
    await act(async () => {});
    expect(composer).toHaveValue('next question');
    expect(mockStreamMessage).not.toHaveBeenCalled();
    expect(screen.getByText(/Waiting for active work to finish/)).toBeInTheDocument();
  });

  it('queues Cmd+Enter behind confirmed stop instead of sending after a fixed delay', async () => {
    mockStreaming = true;
    mockChatState.streamingConversations.set('chat-1', { streamAdapter: { canRecoverOnRefresh: true } });
    const { rerender } = render(<ChatPanel agentId='example-agent' conversationId='chat-1' />);
    const composer = screen.getByRole('textbox', { name: 'Message' });
    fireEvent.change(composer, { target: { value: 'replacement question' } });
    fireEvent.keyDown(composer, { key: 'Enter', metaKey: true });
    await waitFor(() => expect(mockChatState.cancelConversationRequest).toHaveBeenCalledWith('chat-1'));
    expect(mockStreamMessage).not.toHaveBeenCalled();
    expect(composer).toHaveValue('');
    mockStreaming = false;
    mockChatState.streamingConversations.clear();
    rerender(<ChatPanel agentId='example-agent' conversationId='chat-1' />);
    await waitFor(() => expect(mockStreamMessage).toHaveBeenCalledTimes(1));
    expect(lastRequest()).toMatchObject({ message: 'replacement question' });
  });

  it("replays a shared read-only response without submitting a prompt or enabling controls", async () => {
    setConversation([message("assistant-example", "assistant", "partial", { turnId: "turn-example", isFinal: false })]);
    const fetchMock = status({ runtime: "harness_engine", status: "idle", run_id: "run-example", turn_id: "turn-example" });
    try {
      render(<ChatPanel agentId="example-agent" conversationId="chat-1" readOnly readOnlyReason="agent_unavailable" />);
      await waitFor(() => expect(mockRecoverRun).toHaveBeenCalledWith("run-example", expect.any(Object), "chat-1"));
      expect(mockChatState.setConversationStreaming).toHaveBeenCalledWith("chat-1", expect.objectContaining({ readOnly: true }));
      await waitFor(() => expect(mockConversation.messages[0]).toMatchObject({ isFinal: true, content: "Recovered final answer" }));
      expect(screen.queryByRole("textbox")).toBeNull();
      expect(screen.getByText("Read-only conversation")).toBeInTheDocument();
      expect(screen.getByText(/Sharing this chat does not grant access to its agent/)).toBeInTheDocument();
      expect(screen.getByText(/To reply, ask the owner to share the agent with you/)).toBeInTheDocument();
      expect(mockStreamMessage).not.toHaveBeenCalled();
    } finally { fetchMock.mockRestore(); }
  });

  it.each(["running", "idle"])("rebuilds a missing assistant from a matching %s run without sending the prompt again", async (runStatus) => {
    setConversation([message("user-example", "user", "saved prompt", { turnId: "turn-example" })]);
    const fetchMock = status({ runtime: "harness_engine", status: runStatus, run_id: "run-example", turn_id: "turn-example" });
    try {
      render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
      await waitFor(() => expect(mockRecoverRun).toHaveBeenCalledWith("run-example", expect.any(Object), "chat-1"));
      await waitFor(() => expect(mockConversation.messages.at(-1)).toMatchObject({ role: "assistant", turnId: "turn-example", content: "Recovered final answer", isFinal: true }));
      expect(mockStreamMessage).not.toHaveBeenCalled();
    } finally { fetchMock.mockRestore(); }
  });

  it.each([undefined, "turn-previous"])("does not attach an unrelated running turn (%s)", async (turnId) => {
    setConversation([message("user-example", "user", "saved prompt", { turnId: "turn-next" })]);
    const fetchMock = status({ runtime: "harness_engine", status: "running", run_id: "run-example", turn_id: turnId });
    try {
      render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
      await act(async () => {});
      expect(mockRecoverRun).not.toHaveBeenCalled();
      expect(mockChatState.addMessage).not.toHaveBeenCalled();
    } finally { fetchMock.mockRestore(); }
  });

  it("does not attach an earlier completed run to a later saved prompt", async () => {
    setConversation([message("user-example", "user", "unsent prompt", { turnId: "turn-next" })]);
    const fetchMock = status({ runtime: "harness_engine", status: "idle", run_id: "run-example", turn_id: "turn-previous" });
    try {
      render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/v1/chat/stream/status", expect.any(Object)));
      await act(async () => {});
      expect(mockRecoverRun).not.toHaveBeenCalled();
      expect(mockChatState.addMessage).not.toHaveBeenCalled();
    } finally { fetchMock.mockRestore(); }
  });

  it.each([undefined, null, "turn-other"])("does not replace an unfinished assistant with an unrelated maintenance run (%s)", async (turnId) => {
    setConversation([message("assistant-example", "assistant", "Unfinished answer", { turnId: "turn-example", isFinal: false })]);
    const fetchMock = status({ runtime: "harness_engine", status: "idle", run_id: "run-maintenance", turn_id: turnId });
    try {
      render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      await act(async () => {});
      expect(mockRecoverRun).not.toHaveBeenCalled();
      expect(mockConversation.messages.at(-1)).toMatchObject({ content: "Unfinished answer", isFinal: false });
    } finally { fetchMock.mockRestore(); }
  });

  it("keeps app-owned runs in their application's lifecycle", async () => {
    setConversation([message("user-example", "user", "saved prompt")]);
    const fetchMock = status({ status: "running", run_id: "app-run" });
    try {
      render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
      await act(async () => {});
      expect(mockRecoverRun).not.toHaveBeenCalled();
      expect(mockChatState.addMessage).not.toHaveBeenCalled();
    } finally { fetchMock.mockRestore(); }
  });
});

describe("shared Engine turn discovery", () => {
  const idle = { runtime: "harness_engine", status: "idle", run_id: "old-run", turn_id: "old-turn", is_run_owner: true };
  beforeEach(() => {
    jest.useFakeTimers();
    setConversation([message("old-answer", "assistant", "Previous answer", { turnId: "old-turn", isFinal: true })]);
  });
  afterEach(() => { jest.useRealTimers(); });

  it.each([false, true])("discovers and streams a new turn read-only when is_run_owner=%s", async isOwner => {
    let latest = idle;
    let finish!: () => void;
    const fetchMock = jest.spyOn(global, "fetch").mockImplementation(async () => ({ ok: true, json: async () => ({ data: latest }) }) as Response);
    mockChatState.loadMessagesFromServer.mockImplementationOnce(async () => {
      mockConversation.messages.push(message("remote-prompt", "user", "New shared prompt", { turnId: "new-turn" }));
    });
    mockRecoverRun.mockImplementationOnce(async (_id, callbacks) => {
      callbacks.onContent?.("Live shared answer", []);
      await new Promise<void>(resolve => { finish = resolve; });
      callbacks.onDone?.();
    });
    const view = render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    try {
      await act(async () => {});
      expect(mockRecoverRun).not.toHaveBeenCalled();
      latest = { ...idle, status: "running", run_id: "new-run", turn_id: "new-turn", is_run_owner: isOwner };
      await act(async () => { jest.advanceTimersByTime(3000); });
      expect(mockChatState.loadMessagesFromServer).toHaveBeenCalledWith("chat-1", { force: true });
      expect(mockRecoverRun).toHaveBeenCalledWith("new-run", expect.any(Object), "chat-1");
      expect(mockChatState.setConversationStreaming).toHaveBeenCalledWith("chat-1", expect.objectContaining({ readOnly: true }));
      expect(mockConversation.messages.at(-1)).toMatchObject({ role: "assistant", turnId: "new-turn", isReadOnlyReplay: true });
      expect(finish).toEqual(expect.any(Function));
      expect(mockChatState.streamingConversations.get("chat-1")).toMatchObject({ readOnly: true });
      mockStreaming = true;
      view.rerender(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
      expect(screen.getByRole("button", { name: "Stop generating" })).toBeDisabled();
      expect(mockStreamMessage).not.toHaveBeenCalled();
      expect(mockChatState.cancelConversationRequest).not.toHaveBeenCalled();
      await act(async () => { finish(); });
      expect(mockConversation.messages.at(-1)).toMatchObject({ content: "Live shared answer", isFinal: true });
    } finally { view.unmount(); fetchMock.mockRestore(); }
  });

  it.each([false, true])("loads a turn completed between polls, including an empty chat=%s", async empty => {
    if (empty) setConversation([]);
    let latest = empty ? { ...idle, run_id: "", turn_id: "" } : idle;
    const fetchMock = jest.spyOn(global, "fetch").mockImplementation(async () => ({ ok: true, json: async () => ({ data: latest }) }) as Response);
    mockChatState.loadMessagesFromServer.mockImplementationOnce(async () => {
      mockConversation.messages.push(message("saved-prompt", "user", "Shared prompt", { turnId: "fast-turn" }),
        message("saved-answer", "assistant", "Already completed", { turnId: "fast-turn", isFinal: true }));
    });
    const view = render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    try {
      await act(async () => {});
      latest = { ...idle, run_id: "fast-run", turn_id: "fast-turn" };
      await act(async () => { jest.advanceTimersByTime(3000); });
      view.rerender(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
      expect(screen.getByText("Already completed")).toBeInTheDocument();
      expect(mockConversation.messages.filter(m => m.turnId === "fast-turn")).toHaveLength(2);
      expect(mockRecoverRun).not.toHaveBeenCalled();
      expect(mockStreamMessage).not.toHaveBeenCalled();
    } finally { view.unmount(); fetchMock.mockRestore(); }
  });

  it("keeps discovering later runs after a recovered turn completes", async () => {
    let latest = idle;
    const fetchMock = jest.spyOn(global, "fetch").mockImplementation(async () => ({ ok: true, json: async () => ({ data: latest }) }) as Response);
    mockChatState.loadMessagesFromServer.mockImplementation(async () => {
      mockConversation.messages.push(message(latest.turn_id, "user", "Next prompt", { turnId: latest.turn_id }));
    });
    const view = render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    try {
      await act(async () => {});
      for (const id of ["second", "third"]) {
        latest = { ...idle, status: "running", run_id: `${id}-run`, turn_id: `${id}-turn` };
        await act(async () => { jest.advanceTimersByTime(3000); });
        expect(mockRecoverRun).toHaveBeenLastCalledWith(`${id}-run`, expect.any(Object), "chat-1");
      }
      expect(mockRecoverRun).toHaveBeenCalledTimes(2);
      expect(mockStreamMessage).not.toHaveBeenCalled();
    } finally { view.unmount(); fetchMock.mockRestore(); }
  });

  it("keeps polling an unbound read-only chat until its first run", async () => {
    setConversation([]);
    let latest: Record<string, unknown> = { runtime: "unbound", status: "idle", run_id: null };
    const fetchMock = jest.spyOn(global, "fetch").mockImplementation(async () => ({ ok: true, json: async () => ({ data: latest }) }) as Response);
    mockChatState.loadMessagesFromServer.mockImplementationOnce(async () => {
      mockConversation.messages.push(message("first-prompt", "user", "First shared prompt", { turnId: "first-turn" }));
    });
    const view = render(<ChatPanel agentId="example-agent" conversationId="chat-1" readOnly />);
    try {
      await act(async () => {});
      latest = { runtime: "harness_engine", status: "running", run_id: "first-run", turn_id: "first-turn", is_run_owner: false };
      await act(async () => { jest.advanceTimersByTime(3000); });
      expect(mockRecoverRun).toHaveBeenCalledWith("first-run", expect.any(Object), "chat-1");
      expect(mockConversation.messages.at(-1)).toMatchObject({ content: "Recovered final answer", isReadOnlyReplay: true });
      expect(mockStreamMessage).not.toHaveBeenCalled();
    } finally { view.unmount(); fetchMock.mockRestore(); }
  });

  it("retries a failed replay with backoff, including when the run finishes meanwhile", async () => {
    setConversation([message("remote-prompt", "user", "Shared prompt", { turnId: "new-turn" })]);
    let latest = { ...idle, status: "running", run_id: "new-run", turn_id: "new-turn", is_run_owner: false };
    const fetchMock = jest.spyOn(global, "fetch").mockImplementation(async () => ({ ok: true, json: async () => ({ data: latest }) }) as Response);
    mockRecoverRun.mockRejectedValueOnce(new Error("Temporary disconnection")).mockRejectedValueOnce(new Error("Still disconnected"));
    const view = render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    try {
      await act(async () => {});
      expect(mockRecoverRun).toHaveBeenCalledTimes(1);
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      expect(mockRecoverRun).toHaveBeenCalledTimes(1);
      await act(async () => { jest.advanceTimersByTime(3000); });
      expect(mockRecoverRun).toHaveBeenCalledTimes(2);
      latest = { ...latest, status: "idle" };
      await act(async () => { jest.advanceTimersByTime(3000); });
      expect(mockRecoverRun).toHaveBeenCalledTimes(2);
      await act(async () => { jest.advanceTimersByTime(3000); });
      expect(mockRecoverRun).toHaveBeenCalledTimes(3);
      expect(mockConversation.messages.at(-1)).toMatchObject({ content: "Recovered final answer", turnStatus: "done", error: undefined });
      expect(mockStreamMessage).not.toHaveBeenCalled();
    } finally { view.unmount(); fetchMock.mockRestore(); }
  });

  it("stops discovery after access is revoked and disposes its timer", async () => {
    let denied = false;
    const fetchMock = jest.spyOn(global, "fetch").mockImplementation(async () => denied
      ? { ok: false, status: 403 } as Response : { ok: true, json: async () => ({ data: idle }) } as Response);
    const view = render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    try {
      await act(async () => {});
      denied = true;
      await act(async () => { jest.advanceTimersByTime(3000); });
      const calls = fetchMock.mock.calls.length;
      await act(async () => { jest.advanceTimersByTime(30_000); window.dispatchEvent(new Event("focus")); });
      expect(fetchMock).toHaveBeenCalledTimes(calls);
      view.unmount();
      await act(async () => { jest.advanceTimersByTime(30_000); });
      expect(fetchMock).toHaveBeenCalledTimes(calls);
      expect(mockChatState.loadMessagesFromServer).not.toHaveBeenCalled();
    } finally { view.unmount(); fetchMock.mockRestore(); }
  });

  it("discards a pending status when this window has started its own turn", async () => {
    let finish!: (value: Response) => void;
    const fetchMock = jest.spyOn(global, "fetch").mockImplementation(async url => url === "/api/v1/chat/stream/status"
      ? new Promise<Response>(resolve => { finish = resolve; })
      : { ok: true, json: async () => ({ data: [] }) } as Response);
    const view = render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    try {
      await act(async () => {});
      mockChatState.streamingConversations.set("chat-1", { readOnly: false });
      await act(async () => { finish({ ok: true, json: async () => ({ data: {
        ...idle, status: "running", run_id: "remote-run", turn_id: "remote-turn",
      } }) } as Response); });
      expect(mockChatState.loadMessagesFromServer).not.toHaveBeenCalled();
      expect(mockRecoverRun).not.toHaveBeenCalled();
      expect(mockChatState.setConversationStreaming).not.toHaveBeenCalled();
    } finally { view.unmount(); fetchMock.mockRestore(); }
  });

  it("renders replay events on their registered assistant rather than a later saved answer", async () => {
    const liveEvents = [{ type: "tool_start", timestamp: new Date(), name: "example" }];
    const savedEvents = [{ type: "tool_end", timestamp: new Date(), name: "other" }];
    setConversation([message("active-reply", "assistant", "Partial answer", { turnId: "active-turn", isFinal: false }),
      message("other-reply", "assistant", "Another completed answer", { turnId: "other-turn", isFinal: true, streamEvents: savedEvents as ChatMessage["streamEvents"] })],
      { streamEvents: liveEvents as Conversation["streamEvents"] });
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue({ ok: true, json: async () => ({ data: [] }) } as Response);
    mockStreaming = true;
    mockChatState.streamingConversations.set("chat-1", { messageId: "active-reply", readOnly: true });
    const view = render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    try {
      expect(mockUseAgentTimeline).toHaveBeenCalledWith(liveEvents, true, undefined);
      expect(mockUseAgentTimeline).toHaveBeenCalledWith(savedEvents, false, undefined);
      expect(mockUseAgentTimeline).not.toHaveBeenCalledWith(liveEvents, false, expect.anything());
      expect(screen.getByRole("button", { name: "Stop generating" })).toBeDisabled();
    } finally { view.unmount(); fetchMock.mockRestore(); }
  });

  it("replays the matching shared turn when another reply was saved later", async () => {
    setConversation([message("active-prompt", "user", "Still running", { turnId: "active-turn" }),
      message("other-reply", "assistant", "Another completed answer", { turnId: "other-turn", isFinal: true })]);
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue({ ok: true, json: async () => ({ data: {
      ...idle, status: "running", run_id: "active-run", turn_id: "active-turn",
    } }) } as Response);
    const view = render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    try {
      await act(async () => {});
      expect(mockRecoverRun).toHaveBeenCalledWith("active-run", expect.any(Object), "chat-1");
      expect(mockChatState.setConversationStreaming).toHaveBeenCalledWith("chat-1", expect.objectContaining({ readOnly: true }));
      expect(mockConversation.messages.find(m => m.id === "other-reply")).toMatchObject({ content: "Another completed answer", isFinal: true });
      expect(mockConversation.messages.at(-1)).toMatchObject({ turnId: "active-turn", timestamp: mockConversation.messages[0].timestamp });
    } finally { view.unmount(); fetchMock.mockRestore(); }
  });
});

it("starts a separate chat from the agent picker and leaves the shared source untouched", async () => {
  const original = { ...mockConversation, participants: [{ type: "agent" as const, id: "original-agent" }], sharing: { shared_with: ["viewer@example.test"] } };
  mockConversation = original;
  const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue({ ok: true, json: async () => ({ success: true, data: [
    { _id: "other-agent", name: "Other Agent", enabled: true },
  ] }) } as Response);
  const update = jest.spyOn(apiClient, "updateConversation");
  try {
    render(<ChatPanel agentId="original-agent" conversationId="chat-1" readOnly readOnlyReason="agent_unavailable" />);
    fireEvent.click(screen.getByRole("button", { name: "New chat with another agent" }));
    expect(screen.getByRole("button", { name: "Start new chat" })).toBeDisabled();
    fireEvent.click(screen.getByRole("combobox"));
    fireEvent.click(await screen.findByRole("option", { name: "Other Agent" }));
    fireEvent.click(screen.getByRole("button", { name: "Start new chat" }));
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/chat/new-chat"));
    expect(mockChatState.createConversation).toHaveBeenCalledWith("other-agent", { activate: false });
    expect(mockConversation).toBe(original);
    expect(update).not.toHaveBeenCalled();
  } finally { fetchMock.mockRestore(); update.mockRestore(); }
});

describe("durable turn admission", () => {
  it.each(["resolve", "reject"])("does not dispatch after Stop during a save that will %s", async outcome => {
    let finishSave!: () => void;
    mockChatState.saveMessagesToServer.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
      finishSave = () => outcome === "resolve" ? resolve() : reject(new Error("Delayed save failed"));
    }));
    const { rerender } = render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    fireEvent.click(screen.getAllByRole("button", { name: "Retry this prompt" })[0]);
    await waitFor(() => expect(mockChatState.saveMessagesToServer).toHaveBeenCalled());
    const pending = mockConversation.messages.at(-1)!;
    mockStreaming = true;
    rerender(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    mockChatState.cancelConversationRequest.mockImplementationOnce(id => {
      mockChatState.streamingConversations.delete(id);
    });
    fireEvent.click(screen.getByRole("button", { name: "Stop generating" }));
    expect(mockChatState.cancelConversationRequest).toHaveBeenCalledWith("chat-1");
    await act(async () => { finishSave(); });
    expect(mockStreamMessage).not.toHaveBeenCalled();
    expect(pending).toMatchObject({ isFinal: true, turnStatus: "cancelled" });
    expect(mockChatState.appendToMessage).not.toHaveBeenCalled();
  });

  it.each(["resolve", "reject"])("preserves a newer turn when an older save will %s", async outcome => {
    let finishSave!: () => void;
    mockChatState.saveMessagesToServer.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
      finishSave = () => outcome === "resolve" ? resolve() : reject(new Error("Delayed save failed"));
    }));
    render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    fireEvent.click(screen.getAllByRole("button", { name: "Retry this prompt" })[0]);
    await waitFor(() => expect(mockChatState.saveMessagesToServer).toHaveBeenCalled());
    const pending = mockConversation.messages.at(-1)!;
    const newer = { messageId: "newer-answer", streamAdapter: {} };
    mockChatState.streamingConversations.set("chat-1", newer);
    await act(async () => { finishSave(); });
    expect(mockStreamMessage).not.toHaveBeenCalled();
    expect(pending).toMatchObject({ isFinal: true, turnStatus: "cancelled" });
    expect(mockChatState.streamingConversations.get("chat-1")).toBe(newer);
    expect(mockChatState.setConversationStreaming).not.toHaveBeenCalledWith("chat-1", null);
    expect(mockChatState.saveMessagesToServer).toHaveBeenLastCalledWith("chat-1", { assistantMessageId: pending.id });
  });

  it("does not dispatch while its registration is marked stopping", async () => {
    let finishSave!: () => void;
    mockChatState.saveMessagesToServer.mockImplementationOnce(() => new Promise<void>(resolve => { finishSave = resolve; }));
    render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    fireEvent.click(screen.getAllByRole("button", { name: "Retry this prompt" })[0]);
    await waitFor(() => expect(mockChatState.saveMessagesToServer).toHaveBeenCalled());
    mockChatState.streamingConversations.get("chat-1").stopping = true;
    await act(async () => { finishSave(); });
    expect(mockStreamMessage).not.toHaveBeenCalled();
    expect(mockConversation.messages.at(-1)).toMatchObject({ isFinal: true, turnStatus: "cancelled" });
    expect(mockChatState.streamingConversations.has("chat-1")).toBe(false);
  });

  it.each([
    { status: 401, reason: "session_expired", action: "sign_in", title: "Session expired" },
    { status: 403, reason: "missing_role", action: "contact_admin", title: "Access denied" },
    { status: 503, reason: "pdp_unavailable", action: "retry", title: "Authorization service unavailable" },
  ] as const)("uses auth recovery for a $status prompt-save failure", async ({ status, reason, action, title }) => {
    jest.useFakeTimers();
    try {
      mockChatState.saveMessagesToServer.mockRejectedValueOnce(new APIClientError("Save authorization failed", status, "EXAMPLE_AUTH_CODE", reason, action));
      render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
      fireEvent.click(screen.getAllByRole("button", { name: "Retry this prompt" })[0]);
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith(`${title}\nSave authorization failed`, "error", 8000));
      expect(mockChatState.appendToMessage).not.toHaveBeenCalled();
      expect(mockStreamMessage).not.toHaveBeenCalled();
      expect(mockConversation.messages.at(-1)).toMatchObject({ turnStatus: "interrupted" });
      if (action === "sign_in") expect(mockConversation.messages.at(-1)?.error).toBe(reason);
      act(() => jest.advanceTimersByTime(1500));
      if (action === "sign_in") expect(mockSignIn).toHaveBeenCalledWith(undefined, { callbackUrl: window.location.href });
      else expect(mockSignIn).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
  });

  it("waits for the prompt save before starting detached execution", async () => {
    let finishSave!: () => void;
    mockChatState.saveMessagesToServer.mockImplementationOnce(() => new Promise<void>(resolve => { finishSave = resolve; }));
    render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    fireEvent.click(screen.getAllByRole("button", { name: "Retry this prompt" })[0]);
    await waitFor(() => expect(mockChatState.saveMessagesToServer).toHaveBeenCalledWith("chat-1", {
      skipNonFinal: true, requireSuccess: true,
    }));
    expect(mockStreamMessage).not.toHaveBeenCalled();
    await act(async () => { finishSave(); });
    await waitFor(() => expect(mockStreamMessage).toHaveBeenCalledTimes(1));
  });

  it("does not start a detached run when the prompt cannot be saved", async () => {
    mockChatState.saveMessagesToServer.mockRejectedValueOnce(new Error("Durable write failed"));
    render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    fireEvent.click(screen.getAllByRole("button", { name: "Retry this prompt" })[0]);
    await waitFor(() => expect(mockChatState.updateMessage).toHaveBeenCalledWith("chat-1", expect.any(String),
      expect.objectContaining({ turnStatus: "interrupted" })));
    expect(mockChatState.appendToMessage).toHaveBeenCalledWith("chat-1", expect.any(String),
      expect.stringContaining("Durable write failed"));
    expect(mockStreamMessage).not.toHaveBeenCalled();
    expect(mockChatState.setConversationStreaming).toHaveBeenLastCalledWith("chat-1", null);
  });
});

describe("retry alongside edit", () => {
  it("offers retry, regenerate and edit together", () => {
    render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    expect(screen.getAllByRole("button", { name: "Retry this prompt" })).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: "Regenerate response" })).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: "Edit message" })).toHaveLength(2);
  });

  it("re-sends a user prompt as a new turn without rewinding", async () => {
    const history = mockConversation.messages.map((item) => ({ ...item }));
    render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    fireEvent.click(screen.getAllByRole("button", { name: "Retry this prompt" })[0]);
    await waitFor(() => expect(mockStreamMessage).toHaveBeenCalledTimes(1));
    expect(lastRequest()).toEqual(expect.objectContaining({ conversationId: "chat-1", message: "first question" }));
    expect(mockRewind).not.toHaveBeenCalled();
    expect(mockConversation.messages.slice(0, history.length)).toEqual(history);
    expect(mockConversation.messages.slice(history.length)).toEqual([
      expect.objectContaining({ role: "user", content: "first question" }),
      expect.objectContaining({ role: "assistant" }),
    ]);
  });

  it("regenerates an answer from the prompt that preceded it", async () => {
    render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    fireEvent.click(screen.getAllByRole("button", { name: "Regenerate response" })[1]);
    await waitFor(() => expect(mockStreamMessage).toHaveBeenCalledTimes(1));
    expect(lastRequest()).toEqual(expect.objectContaining({ message: "second question" }));
  });

  it.each(["Retry this prompt", "Regenerate response"])("preserves attachments with %s", async (action) => {
    setConversation([
      message("u1", "user", "read this", { attachments: [mockAttachment] }),
      message("a1", "assistant", "answer"),
    ]);
    render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    fireEvent.click(screen.getByRole("button", { name: action }));
    await waitFor(() => expect(mockStreamMessage).toHaveBeenCalledTimes(1));
    expect(lastRequest()).toEqual(expect.objectContaining({
      message: "read this",
      files: [{ mime_type: mockAttachment.mime_type, name: mockAttachment.name, data: mockAttachment.data }],
    }));
    expect(mockConversation.messages[2].attachments).toEqual([expect.objectContaining({
      mime_type: mockAttachment.mime_type, name: mockAttachment.name, data: mockAttachment.data,
    })]);
    expect(mockRewind).not.toHaveBeenCalled();
  });

  it("retries an attachment-only message", async () => {
    setConversation([message("u1", "user", "", { attachments: [mockAttachment] })]);
    render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Retry this prompt" }));
    await waitFor(() => expect(mockStreamMessage).toHaveBeenCalledTimes(1));
    expect(lastRequest()).toEqual(expect.objectContaining({ message: "", files: [expect.objectContaining({ data: mockAttachment.data })] }));
  });

  it.each(["Retry this prompt", "Regenerate response"])("explains unavailable attachments with %s without sending a partial prompt", (action) => {
    setConversation([
      message("u1", "user", "read this", { attachments: [{ ...mockAttachment, data: undefined }] }),
      message("a1", "assistant", "answer"),
    ]);
    const history = [...mockConversation.messages];
    render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    fireEvent.click(screen.getByRole("button", { name: action }));
    expect(mockToast).toHaveBeenCalledWith(expect.stringContaining("Re-upload"), "error", 8000);
    expect(mockStreamMessage).not.toHaveBeenCalled();
    expect(mockChatState.addMessage).not.toHaveBeenCalled();
    expect(mockConversation.messages).toEqual(history);
    expect(mockRewind).not.toHaveBeenCalled();
  });

  it("regenerates the complete queued batch in order with its attachments", async () => {
    setConversation([
      message("old-user", "user", "unrelated", { turnId: "old-turn" }),
      message("old-answer", "assistant", "older answer", { turnId: "old-turn" }),
      message("u1", "user", "first queued", { turnId: "batch", attachments: [mockAttachment] }),
      message("u2", "user", "second queued", { turnId: "batch" }),
      message("a1", "assistant", "batch answer", { turnId: "batch" }),
    ]);
    const history = mockConversation.messages.map((item) => ({ ...item }));
    render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    fireEvent.click(screen.getAllByRole("button", { name: "Regenerate response" })[1]);
    await waitFor(() => expect(mockStreamMessage).toHaveBeenCalledTimes(1));
    expect(lastRequest()).toEqual(expect.objectContaining({
      message: "[Queued message 1]\nfirst queued\n\n[Queued message 2]\nsecond queued",
      files: [expect.objectContaining({ data: mockAttachment.data })],
    }));
    expect(mockConversation.messages.slice(0, history.length)).toEqual(history);
    expect(mockConversation.messages.slice(history.length).map((item) => item.content)).toEqual(["first queued", "second queued", ""]);
    expect(mockRewind).not.toHaveBeenCalled();
  });

  it("does not regenerate a batch when an earlier queued attachment is unavailable", () => {
    setConversation([
      message("u1", "user", "first queued", { turnId: "batch", attachments: [{ ...mockAttachment, data: undefined }] }),
      message("u2", "user", "second queued", { turnId: "batch" }),
      message("a1", "assistant", "batch answer", { turnId: "batch" }),
    ]);
    render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Regenerate response" }));
    expect(mockToast).toHaveBeenCalledWith(expect.stringContaining("Re-upload"), "error", 8000);
    expect(mockStreamMessage).not.toHaveBeenCalled();
    expect(mockChatState.addMessage).not.toHaveBeenCalled();
    expect(mockRewind).not.toHaveBeenCalled();
  });

  it("regenerates legacy messages without turn IDs", async () => {
    setConversation([
      message("u1", "user", "legacy prompt", { turnId: undefined }),
      message("a1", "assistant", "legacy answer", { turnId: undefined }),
    ]);
    render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Regenerate response" }));
    await waitFor(() => expect(mockStreamMessage).toHaveBeenCalledTimes(1));
    expect(lastRequest()).toEqual(expect.objectContaining({ message: "legacy prompt" }));
  });

  it("offers retry on an interrupted response", async () => {
    setConversation([
      message("u1", "user", "long task"),
      message("a1", "assistant", "partial", { isInterrupted: true }),
    ]);
    render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    expect(screen.getByText("Response was interrupted")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(mockStreamMessage).toHaveBeenCalledTimes(1));
    expect(lastRequest()).toEqual(expect.objectContaining({ message: "long task" }));
  });
});

describe("authoritative completion", () => {
  it("does not label an unfinished saved response as done", () => {
    setConversation([message("user-example", "user", "example"), message("assistant-example", "assistant", "partial", { isFinal: false, turnStatus: undefined })]);
    render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    expect(screen.getByText("Completion has not been confirmed by the server.")).toBeInTheDocument();
    expect(screen.queryByText("Response was interrupted")).not.toBeInTheDocument();
  });

  it("keeps a subscription closure interrupted without a server completion event", async () => {
    setConversation([message("user-example", "user", "example"), message("assistant-example", "assistant", "partial", { isFinal: true, isInterrupted: true })]);
    mockStreamMessage.mockResolvedValueOnce(undefined);
    render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(mockConversation.messages.at(-1)).toMatchObject({ turnStatus: "interrupted" }));
  });
});

describe("retry is unavailable when it would be unsafe", () => {
  it("keeps an app draft pending until the remote response releases the composer", async () => {
    mockChatState.externalActivity["chat-1"] = { agentId: "example-agent", state: "running" };
    const onApplied = jest.fn();
    const props = { agentId: "example-agent", conversationId: "chat-1",
      composerDraft: { id: "source-1", text: "Find the source" }, onComposerDraftApplied: onApplied };
    const { rerender } = render(<ChatPanel {...props} />);
    const textarea = screen.getByRole("textbox");
    expect(textarea).toBeDisabled();
    await act(async () => {});
    expect(textarea).toHaveValue("");
    expect(onApplied).not.toHaveBeenCalled();
    mockChatState.externalActivity = {};
    rerender(<ChatPanel {...props} />);
    await waitFor(() => expect(textarea).toHaveValue("Find the source"));
    expect(textarea).toHaveFocus();
    expect(onApplied).toHaveBeenCalledTimes(1);
    expect(mockStreamMessage).not.toHaveBeenCalled();
  });

  const expectNoRetry = () => {
    expect(screen.queryByRole("button", { name: "Retry this prompt" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Regenerate response" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  };

  it("hides retry while a response is streaming", () => {
    mockStreaming = true;
    render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    expectNoRetry();
  });

  it("hides retry while another client is streaming the conversation", () => {
    mockChatState.externalActivity["chat-1"] = { agentId: "example-agent", turnId: "external-turn", state: "running" };
    render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    expectNoRetry();
  });

  it("hides retry in a read-only shared conversation", () => {
    render(<ChatPanel agentId="example-agent" conversationId="chat-1" readOnly readOnlyReason="shared_readonly" />);
    expect(screen.getByText("Read-only conversation")).toBeInTheDocument();
    expect(screen.getByText(/ask the owner for Can edit access to this chat/)).toBeInTheDocument();
    expectNoRetry();
  });

  it("hides retry in autonomous run history", () => {
    setConversation(
      [
        message("u1", "user", "run request", { autonomousRunId: "r1", autonomousExecutionContextId: "c1", autonomousMessageKind: "run_request" }),
        message("a1", "assistant", "run response", { autonomousRunId: "r1", autonomousExecutionContextId: "c1", autonomousMessageKind: "run_response" }),
      ],
      { source: "autonomous", task_id: "example-task" },
    );
    render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    expectNoRetry();
  });
});

it("enforces the app policy for picker, paste, drop and file-only submission", async () => {
  const path = "/api/agentic-apps/runtime/example/api/chat";
  const agent = { presentation: { attachmentPolicyPath: path } } as import("@/types/dynamic-agent").DynamicAgentConfig;
  const fetchMock = jest.spyOn(global, "fetch").mockImplementation(async url => ({
    ok: true, json: async () => url === path ? { maxFiles: 1, formats: [
      { extensions: ["pdf"], mimeType: "application/pdf", maxBytes: 10 },
    ] } : { data: [] },
  } as Response));
  try {
    const { container } = render(<ChatPanel agentId="example-agent" conversationId="chat-1" agent={agent} />);
    const picker = container.querySelector('input[type="file"]')!;
    await waitFor(() => expect(picker).toHaveAttribute("accept", ".pdf"));
    expect(picker).not.toHaveAttribute("multiple");
    const composer = screen.getByRole("textbox", { name: "Message" });
    fireEvent.paste(composer, { clipboardData: { files: [new File(["x"], "invalid.png")] } });
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.stringContaining("supported file"), "error", 6000));
    fireEvent.drop(composer, { dataTransfer: { files: [new File(["12345678901"], "large.pdf")] } });
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.stringContaining("10 B"), "error", 6000));
    expect(mockStreamMessage).not.toHaveBeenCalled();
    fireEvent.change(picker, { target: { files: [new File(["%PDF-"], "sample.pdf")] } });
    fireEvent.keyDown(composer, { key: "Enter" });
    await waitFor(() => expect(lastRequest()).toMatchObject({ message: "Summarize the attached file.",
      files: [{ name: "sample.pdf", mime_type: "application/pdf", data: "JVBERi0=" }] }));
  } finally { fetchMock.mockRestore(); }
});

it("shows an attachment rejection as plain text and removes retries from both bubbles", async () => {
  setConversation([]);
  const { StreamError } = jest.requireActual("@/lib/streaming/stream-error");
  mockStreamMessage.mockRejectedValueOnce(new StreamError("Select an unlocked file.", 422, "INVALID_ATTACHMENT"));
  const { container, rerender } = render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
  fireEvent.change(container.querySelector('input[type="file"]')!, {
    target: { files: [new File(["%PDF-"], "example.pdf", { type: "application/pdf" })] },
  });
  const composer = screen.getByRole("textbox", { name: "Message" });
  fireEvent.change(composer, { target: { value: "Summarize" } });
  fireEvent.keyDown(composer, { key: "Enter" });
  await waitFor(() => expect(mockConversation.messages.at(-1)).toMatchObject({ error: "ATTACHMENT_REJECTED", isFinal: true }));
  rerender(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
  expect(screen.getByRole("alert")).toHaveTextContent("Select an unlocked file.");
  expect(screen.queryByText("Response was interrupted")).toBeNull();
  expect(screen.queryByRole("button", { name: /Retry|Regenerate response/ })).toBeNull();
});

it("leaves text available when attachment discovery fails", async () => {
  const path = "/api/agentic-apps/runtime/example/api/chat";
  const agent = { presentation: { attachmentPolicyPath: path } } as import("@/types/dynamic-agent").DynamicAgentConfig;
  const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue({ ok: false } as Response);
  try {
    render(<ChatPanel agentId="example-agent" conversationId="chat-1" agent={agent} />);
    expect(await screen.findByText(/File support is unavailable/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Attach files" })).toBeDisabled();
    const composer = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(composer, { target: { value: "Text only" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    await waitFor(() => expect(lastRequest()).toMatchObject({ message: "Text only" }));
  } finally { fetchMock.mockRestore(); }
});

it.each([
  ["slides.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation", "", "PK\x03\x04slides"],
  ["example.json", "application/json", "application/json", '{"value":42}'],
  ["config.yml", "application/yaml", "application/x-yaml", "enabled: true"],
])("sends advertised %s through the full chat with its original bytes", async (name, mime, browserType, content) => {
  const path = "/api/agentic-apps/runtime/example/api/chat";
  const agent = { presentation: { attachmentPolicyPath: path } } as import("@/types/dynamic-agent").DynamicAgentConfig;
  const extension = name.split(".").pop()!;
  const fetchMock = jest.spyOn(global, "fetch").mockImplementation(async url => ({
    ok: true, json: async () => url === path ? { maxFiles: 1, formats: [
      { extensions: [extension], mimeType: mime, maxBytes: 64 },
    ] } : { data: [] },
  } as Response));
  try {
    const { container } = render(<ChatPanel agentId="example-agent" conversationId="chat-1" agent={agent} />);
    const picker = container.querySelector('input[type="file"]')!;
    await waitFor(() => expect(picker).toHaveAttribute("accept", "." + extension));
    const composer = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(composer, { target: { value: "Find the marker" } });
    fireEvent.change(picker, { target: { files: [new File([content], name, { type: "image/png" })] } });
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.stringContaining("does not match"), "error", 6000));
    expect(composer).toHaveValue("Find the marker");
    expect(mockStreamMessage).not.toHaveBeenCalled();
    fireEvent.change(picker, { target: { files: [new File([content], name, { type: browserType })] } });
    fireEvent.keyDown(composer, { key: "Enter" });
    await waitFor(() => expect(lastRequest()).toMatchObject({
      message: "Find the marker", files: [{ name, mime_type: mime, data: btoa(content) }],
    }));
  } finally { fetchMock.mockRestore(); }
});

it("retains the Home handoff on discovery failure and rechecks the draft after recovery", async () => {
  const path = "/api/agentic-apps/runtime/example/api/chat";
  const agent = { presentation: { attachmentPolicyPath: path } } as import("@/types/dynamic-agent").DynamicAgentConfig;
  let ready = false;
  const fetchMock = jest.spyOn(global, "fetch").mockImplementation(async url => ({
    ok: url === path && ready, json: async () => ({ maxFiles: 1, formats: [
      { extensions: ["md"], mimeType: "text/plain", maxBytes: 10 },
    ] }),
  } as Response));
  try {
    setPendingFirstMessage("chat-1", "", [{ name: "draft.md", data: "YWJj", mime_type: "text/markdown" }]);
    const { container } = render(<ChatPanel agentId="example-agent" conversationId="chat-1" agent={agent} />);
    expect(await screen.findByText("draft.md")).toBeInTheDocument();
    expect(mockStreamMessage).not.toHaveBeenCalled();
    ready = true;
    fireEvent.click(screen.getByRole("button", { name: "Retry file support" }));
    await waitFor(() => expect(container.querySelector('input[type="file"]')).toHaveAttribute("accept", ".md"));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Message" }), { key: "Enter" });
    await waitFor(() => expect(lastRequest()).toMatchObject({
      files: [{ name: "draft.md", data: "YWJj", mime_type: "text/plain" }],
    }));
    expect(mockStreamMessage).toHaveBeenCalledTimes(1);
  } finally { fetchMock.mockRestore(); }
});

it("does not classify ordinary interrupted text as a permanent rejection", () => {
  setConversation([
    message("u", "user", "read", { turnId: "t" }),
    message("a", "assistant", "Attachment rejected. Here is an example.", { turnId: "t", isFinal: true, turnStatus: "interrupted" }),
  ]);
  render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
  expect(screen.getByRole("button", { name: "Retry this prompt" })).toBeInTheDocument();
});

it("holds the Home handoff until the current response has finished", async () => {
  const path = "/api/agentic-apps/runtime/handoff/api/chat";
  const agent = { presentation: { attachmentPolicyPath: path } } as import("@/types/dynamic-agent").DynamicAgentConfig;
  const fetchMock = jest.spyOn(global, "fetch").mockImplementation(async url => ({
    ok: url === path, json: async () => ({ maxFiles: 1, formats: [
      { extensions: ["txt"], mimeType: "text/plain", maxBytes: 10 },
    ] }),
  } as Response));
  try {
    setPendingFirstMessage("chat-1", "Home question", [mockAttachment]);
    mockStreaming = true;
    const panel = <ChatPanel agentId="example-agent" conversationId="chat-1" agent={agent} />;
    const view = render(panel);
    await waitFor(() => expect(view.container.querySelector('input[type="file"]')).toHaveAttribute("accept", ".txt"));
    expect(mockStreamMessage).not.toHaveBeenCalled();
    mockStreaming = false;
    view.rerender(<ChatPanel agentId="example-agent" conversationId="chat-1" agent={agent} />);
    await waitFor(() => expect(lastRequest()).toMatchObject({
      message: "Home question", files: [expect.objectContaining({ data: mockAttachment.data })],
    }));
    expect(mockStreamMessage).toHaveBeenCalledTimes(1);
  } finally { fetchMock.mockRestore(); }
});

it.each([503, 403])("only reuses known limits for saved turns during a transient policy outage (%i)", async status => {
  const path = "/api/agentic-apps/runtime/replay" + status + "/api/chat";
  const agent = { presentation: { attachmentPolicyPath: path } } as import("@/types/dynamic-agent").DynamicAgentConfig;
  let outage = false;
  const fetchMock = jest.spyOn(global, "fetch").mockImplementation(async url => ({
    ok: url === path && !outage, status: outage ? status : 200, json: async () => ({ maxFiles: 1, formats: [
      { extensions: ["txt"], mimeType: "text/plain", maxBytes: 10 },
    ] }),
  } as Response));
  try {
    setConversation([message("u1", "user", "read this", { attachments: [mockAttachment] }), message("a1", "assistant", "answer")]);
    const panel = <ChatPanel agentId="example-agent" conversationId="chat-1" agent={agent} />;
    const first = render(panel);
    await waitFor(() => expect(first.container.querySelector('input[type="file"]')).toHaveAttribute("accept", ".txt"));
    first.unmount();
    outage = true;
    render(panel);
    await screen.findByRole("button", { name: "Retry file support" });
    expect(screen.getByRole("button", { name: "Attach files" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Retry this prompt" }));
    if (status === 503) {
      await waitFor(() => expect(lastRequest()).toMatchObject({ files: [expect.objectContaining({ data: mockAttachment.data })] }));
    } else {
      expect(mockToast).toHaveBeenCalledWith(expect.stringContaining("unavailable"), "error");
      expect(mockStreamMessage).not.toHaveBeenCalled();
    }
  } finally { fetchMock.mockRestore(); }
});

it("restores the edited prompt and file when limits expire during rewind", async () => {
  const path = "/api/agentic-apps/runtime/rewind/api/chat";
  const agent = { presentation: { attachmentPolicyPath: path } } as import("@/types/dynamic-agent").DynamicAgentConfig;
  let outage = false;
  const now = Date.now();
  const clock = jest.spyOn(Date, "now").mockReturnValue(now);
  const fetchMock = jest.spyOn(global, "fetch").mockImplementation(async url => ({
    ok: url === path && !outage, status: outage ? 503 : 200, json: async () => ({ maxFiles: 1, formats: [
      { extensions: ["txt"], mimeType: "text/plain", maxBytes: 10 },
    ] }),
  } as Response));
  try {
    setConversation([message("u1", "user", "original", { attachments: [mockAttachment] }), message("a1", "assistant", "answer")]);
    const panel = <ChatPanel agentId="example-agent" conversationId="chat-1" agent={agent} />;
    const first = render(panel);
    await waitFor(() => expect(first.container.querySelector('input[type="file"]')).toHaveAttribute("accept", ".txt"));
    first.unmount();
    outage = true;
    mockRewind.mockImplementationOnce(async () => {
      clock.mockReturnValue(now + 301_000);
      return {} as never;
    });
    render(panel);
    await screen.findByRole("button", { name: "Retry file support" });
    fireEvent.click(screen.getByRole("button", { name: "Edit message" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Edit message" }), { target: { value: "replacement" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and send" }));
    fireEvent.click(await screen.findByRole("button", { name: "Rewind and send" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("replacement"));
    expect(screen.getByText("example.txt")).toBeInTheDocument();
    expect(mockRewind).toHaveBeenCalledTimes(1);
    expect(mockStreamMessage).not.toHaveBeenCalled();
  } finally { clock.mockRestore(); fetchMock.mockRestore(); }
});

it("serializes Home and queued turns when discovery finishes during a stream", async () => {
  const path = "/api/agentic-apps/runtime/serial/api/chat";
  const agent = { presentation: { attachmentPolicyPath: path } } as import("@/types/dynamic-agent").DynamicAgentConfig;
  const fetchMock = jest.spyOn(global, "fetch").mockImplementation(async url => ({
    ok: url === path, json: async () => ({ maxFiles: 1, formats: [
      { extensions: ["txt"], mimeType: "text/plain", maxBytes: 10 },
    ] }),
  } as Response));
  try {
    setPendingFirstMessage("chat-1", "From Home", [mockAttachment]);
    mockStreaming = true;
    const panel = () => <ChatPanel agentId="example-agent" conversationId="chat-1" agent={agent} />;
    const view = render(panel());
    const composer = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(composer, { target: { value: "Queued later" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    await waitFor(() => expect(composer).toHaveValue(""));
    await waitFor(() => expect(view.container.querySelector('input[type="file"]')).toHaveAttribute("accept", ".txt"));
    mockStreaming = false;
    view.rerender(panel());
    await waitFor(() => expect(mockStreamMessage).toHaveBeenCalled());
    expect(mockStreamMessage.mock.calls[0][0]).toMatchObject({ message: "From Home" });
    expect(mockConversation.messages.filter(item => item.role === "user" && item.content === "From Home")).toHaveLength(1);
    // This mock store does not notify React. Replay the two updates emitted by
    // the real store when Home registers its stream and the stream completes.
    mockStreaming = true;
    view.rerender(panel());
    mockStreaming = false;
    view.rerender(panel());
    await waitFor(() => expect(lastRequest()).toMatchObject({ message: "Queued later" }));
    expect(mockStreamMessage).toHaveBeenCalledTimes(2);
  } finally { fetchMock.mockRestore(); }
});

it("keeps a queued file when policy lookup fails and sends the independent text", async () => {
  const agent = { presentation: { attachmentPolicyPath: "/api/agentic-apps/runtime/example/api/chat" } } as import("@/types/dynamic-agent").DynamicAgentConfig;
  const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue({ ok: false } as Response);
  try {
    mockStreaming = true;
    const view = render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
    const composer = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(view.container.querySelector('input[type="file"]')!, {
      target: { files: [new File(["%PDF-"], "queued.pdf", { type: "application/pdf" })] },
    });
    fireEvent.change(composer, { target: { value: "Read my file" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    await waitFor(() => expect(composer).toHaveValue(""));
    fireEvent.change(composer, { target: { value: "Independent question" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    await waitFor(() => expect(composer).toHaveValue(""));
    mockStreaming = false;
    view.rerender(<ChatPanel agentId="example-agent" conversationId="chat-1" agent={agent} />);
    await waitFor(() => expect(lastRequest()).toMatchObject({ message: "Independent question" }));
    expect(screen.getByText("Read my file")).toBeInTheDocument();
    expect(mockStreamMessage).toHaveBeenCalledTimes(1);
  } finally { fetchMock.mockRestore(); }
});

it("shows a configuration action instead of Retry for a rejected admission", () => {
  setConversation([message("user", "user", "what is your harness?"), message("assistant", "assistant", "MCP server disabled. Nothing was executed.", { isFinal: true, turnStatus: "interrupted", error: "HARNESS_AGENT_NOT_READY" })]);
  render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
  expect(screen.getByText("Agent configuration needs attention")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Open agent settings" })).toHaveAttribute("href", "/dynamic-agents?tab=agents&agent=example-agent");
  expect(screen.queryByRole("button", { name: "Retry", exact: true })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Regenerate response" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Retry this prompt" })).not.toBeInTheDocument();
  expect(screen.queryByText("Response was interrupted")).not.toBeInTheDocument();
});

it("hides retry for every user bubble in a rejected batch while retaining other turns", () => {
  setConversation([
    message("healthy-user", "user", "Earlier request", { turnId: "healthy-turn" }),
    message("healthy-answer", "assistant", "Completed response", { turnId: "healthy-turn", isFinal: true }),
    message("blocked-user-one", "user", "First queued prompt", { turnId: "blocked-turn" }),
    message("blocked-user-two", "user", "Second queued prompt", { turnId: "blocked-turn" }),
    message("blocked-answer", "assistant", "MCP connection needs repair", { turnId: "blocked-turn", isFinal: true, turnStatus: "interrupted", error: "HARNESS_AGENT_NOT_READY" }),
  ]);
  render(<ChatPanel agentId="example-agent" conversationId="chat-1" />);
  expect(screen.getAllByRole("button", { name: "Retry this prompt" })).toHaveLength(1);
  expect(screen.getByRole("link", { name: "Open agent settings" })).toBeInTheDocument();
  expect(screen.getAllByRole("button", { name: "Regenerate response" })).toHaveLength(1);
});
