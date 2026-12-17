import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { useChatStore } from "@/store/chat-store";
import type { Conversation } from "@/types/a2a";

import { applyAssistantFontScale } from "@/lib/appearance-preferences";
import { AgenticAppAssistantOverlay } from "../AgenticAppAssistantOverlay";

jest.mock("../AssistantConnectionGuidance", () => ({ AssistantConnectionGuidance: ({ appId }: { appId: string }) => <button type="button" data-app-id={appId}>Connect</button> }));

jest.mock("@/native-extensions/HostConversationActions", () => ({ __esModule: true, default: () => <h2>Saved app chat</h2> }));

function action(name: string): HTMLElement {
  if (!screen.queryByRole("button", { name })) fireEvent.click(screen.getByRole("button", { name: "Conversation actions" }));
  return screen.getByRole("button", { name });
}

const mockCreateConversation = jest.fn();
const mockDeleteConversation = jest.fn();
const mockLoadConversationsFromServer = jest.fn();
const mockLoadMessagesFromServer = jest.fn();
const mockSetActiveConversation = jest.fn();
const mockFindConversation = jest.fn();
const mockRestoreConversation = jest.fn();
let mockSearchSnapshot: string | null = null;
jest.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(mockSearchSnapshot ?? window.location.search) }));
jest.mock("@/native-extensions/host-chat", () => ({ loadHostConversation: (...args: unknown[]) => mockRestoreConversation(...args) }));
jest.mock("@/lib/agentic-apps/assistant-conversations", () => ({
  ...jest.requireActual("@/lib/agentic-apps/assistant-conversations"),
  findLatestAppConversation: (...args: unknown[]) => mockFindConversation(...args),
}));
const mockChatStoreState: {
  activeConversationId: string | null;
  conversations: Conversation[];
  createConversation: typeof mockCreateConversation;
  deleteConversation: typeof mockDeleteConversation;
  loadConversationsFromServer: typeof mockLoadConversationsFromServer;
  loadMessagesFromServer: typeof mockLoadMessagesFromServer;
  setActiveConversation: typeof mockSetActiveConversation;
} = {
  activeConversationId: "previous-conversation",
  conversations: [],
  createConversation: mockCreateConversation,
  deleteConversation: mockDeleteConversation,
  loadConversationsFromServer: mockLoadConversationsFromServer,
  loadMessagesFromServer: mockLoadMessagesFromServer,
  setActiveConversation: mockSetActiveConversation,
};

jest.mock("@/store/chat-store", () => ({ useChatStore: jest.fn() }));

jest.mock("@/components/chat/DynamicAgentChatPanel", () => ({
  ChatPanel: ({
    conversationId,
    agentId,
    clientContext,
    readOnly,
    composerDraft,
    emptyStateTitle,
    showAgentHeader,
    suggestedPrompts,
    messageActions,
  }: {
    conversationId?: string;
    agentId: string;
    clientContext?: Record<string, unknown>;
    readOnly?: boolean;
    composerDraft?: { text: string } | null;
    emptyStateTitle?: string;
    showAgentHeader?: boolean;
    suggestedPrompts?: string[];
    messageActions?: Array<{ id: string }>;
  }) => (
    <div
      data-testid="chat-panel"
      data-conversation-id={conversationId}
      data-agent-id={agentId}
      data-empty-title={emptyStateTitle}
      data-agent-header={String(showAgentHeader)}
      data-suggestions={JSON.stringify(suggestedPrompts ?? [])}
      data-message-actions={JSON.stringify((messageActions ?? []).map(a => a.id))}
      data-draft={composerDraft?.text ?? ""}
      data-context={JSON.stringify(clientContext ?? {})}
      data-read-only={String(Boolean(readOnly))}
    />
  ),
}));

describe("AgenticAppAssistantOverlay", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSearchSnapshot = null;
    window.localStorage.clear();
    window.history.replaceState(null, "", "/");
    mockChatStoreState.activeConversationId = "previous-conversation";
    mockChatStoreState.conversations = [];
    mockCreateConversation.mockResolvedValue("assistant-conversation");
    mockDeleteConversation.mockResolvedValue(undefined);
    mockLoadConversationsFromServer.mockResolvedValue(undefined);
    mockLoadMessagesFromServer.mockResolvedValue(undefined);
    mockSetActiveConversation.mockImplementation((id) => { mockChatStoreState.activeConversationId = id; });
    mockFindConversation.mockImplementation(async () => mockChatStoreState.conversations.at(-1) ?? null);
    mockRestoreConversation.mockImplementation(async (appId: string, agentId: string, id: string) => ({ saved: {
      _id: id, title: "Saved app chat", access_level: "owner", participants: [{ type: "agent", id: agentId }],
      created_at: new Date("2026-01-01"), updated_at: new Date("2026-01-01"),
      metadata: { conversation_surface: "agentic-app", agentic_app_id: appId, agentic_app_agent_id: agentId },
    } }));
    const mockUseChatStore = useChatStore as unknown as jest.Mock & {
      getState: () => typeof mockChatStoreState;
    };
    mockUseChatStore.mockImplementation(
      (selector: (state: typeof mockChatStoreState) => unknown) => selector(mockChatStoreState),
    );
    mockUseChatStore.getState = () => mockChatStoreState;
    Object.assign(mockUseChatStore, { setState: jest.fn((update: (state: typeof mockChatStoreState) => object) =>
      Object.assign(mockChatStoreState, update(mockChatStoreState))) });
  });

  afterEach(() => jest.restoreAllMocks());

  it("places the view tabs below the assistant header", async () => {
    renderExampleOverlay();
    await screen.findByTestId("chat-panel");
    const tabs = screen.getByRole("tablist", { name: "Ask Example views" });
    const header = screen.getByRole("button", { name: "Conversation actions" }).closest("header");
    expect(tabs.previousElementSibling).toBe(header);
    expect(tabs).toContainElement(screen.getByRole("tab", { name: "Chat" }));
    expect(tabs).toContainElement(screen.getByRole("tab", { name: "History" }));
    expect(header).toContainElement(screen.getByRole("button", { name: "Connect" }));
    expect(screen.getByRole("button", { name: "Connect" })).toHaveAttribute("data-app-id", "example-app");
    expect(header).toContainElement(screen.getByRole("button", { name: "Conversation actions" }));
  });

  it("renders a floating launcher and opens an opaque shared chat panel", async () => {
    const onOpenChange = jest.fn();
    const { rerender } = render(
      <AgenticAppAssistantOverlay
        appId="example-app"
        appName="Example App"
        activeContext={null}
        onClearContext={jest.fn()}
        assistantAgentId="agent-example"
        open={false}
        onOpenChange={onOpenChange}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open Ask CAIPE" }));
    expect(onOpenChange).toHaveBeenCalledWith(true);

    rerender(
      <AgenticAppAssistantOverlay
        appId="example-app"
        appName="Example App"
        assistantLabel="Ask Example"
        assistantAgentName="Example Assistant"
        activeContext={null}
        onClearContext={jest.fn()}
        assistantAgentId="agent-example"
        open
        onOpenChange={onOpenChange}
      />,
    );

    expect(screen.getByRole("dialog", { name: "Example Assistant" })).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Example Assistant" })).toHaveClass("bg-background");
    expect(screen.queryByRole("button", { name: /translucent assistant mode/ })).not.toBeInTheDocument();
    expect(screen.getByText("Starting Ask Example…")).toBeInTheDocument();
    await waitFor(() => {
      expect(mockCreateConversation).toHaveBeenCalledWith("agent-example", {
        activate: false,
        title: "Example App Assistant",
        metadata: {
          conversation_surface: "agentic-app",
          agentic_app_id: "example-app",
          agentic_app_agent_id: "agent-example",
        },
      });
    });
    const chat = await screen.findByTestId("chat-panel");
    expect(chat).toHaveAttribute("data-conversation-id", "assistant-conversation");
    expect(chat).toHaveAttribute("data-agent-id", "agent-example");
    expect(chat).toHaveAttribute("data-empty-title", "Ask Example");
    expect(chat).toHaveAttribute("data-agent-header", "false");
    expect(chat).toHaveAttribute("data-suggestions", "[]");
  });

  describe("app message actions", () => {
    const actions = [
      { id: "flag-answer", label: "Flag answer", icon: "flag" as const, path: "/api/example/actions/flag" },
      { id: "mark", label: "Mark", icon: "check" as const, path: "/api/example/actions/mark" },
    ];
    const options = { version: "1.0" as const, messageActions: actions };
    const props = { appId: "example-app", appName: "Example App", assistantAgentId: "agent-example", activeContext: null,
      onClearContext: jest.fn(), open: true, onOpenChange: jest.fn(), options };

    it("hides every action until the app configures visibility", async () => {
      render(<AgenticAppAssistantOverlay {...props} />);
      expect(await screen.findByTestId("chat-panel")).toHaveAttribute("data-message-actions", "[]");
    });

    it("passes on only the actions the app enabled", async () => {
      render(<AgenticAppAssistantOverlay {...props}
        configuration={{ version: "1.0", visible: true, messageActions: { mark: { visible: true }, "flag-answer": { visible: false } } }} />);
      expect(await screen.findByTestId("chat-panel")).toHaveAttribute("data-message-actions", '["mark"]');
    });

    it("hides the actions again when the configuration is cleared", async () => {
      const view = render(<AgenticAppAssistantOverlay {...props}
        configuration={{ version: "1.0", visible: true, messageActions: { mark: { visible: true } } }} />);
      expect(await screen.findByTestId("chat-panel")).toHaveAttribute("data-message-actions", '["mark"]');
      view.rerender(<AgenticAppAssistantOverlay {...props} configuration={undefined} />);
      expect(screen.getByTestId("chat-panel")).toHaveAttribute("data-message-actions", "[]");
    });

    it("ignores enablement for an app that declared no actions", async () => {
      render(<AgenticAppAssistantOverlay {...props} options={{ version: "1.0" }}
        configuration={{ version: "1.0", visible: true, messageActions: { mark: { visible: true } } }} />);
      expect(await screen.findByTestId("chat-panel")).toHaveAttribute("data-message-actions", "[]");
    });
  });

  it("shows only prompts explicitly enabled by the app", async () => {
    render(<AgenticAppAssistantOverlay appId="example-app" appName="Example App"
      assistantAgentId="agent-example" activeContext={null} onClearContext={jest.fn()}
      options={{ version: "1.0", presentation: { showSuggestions: true, suggestedPrompts: ["Explain this example"] } }}
      open onOpenChange={jest.fn()} />);
    expect(await screen.findByTestId("chat-panel")).toHaveAttribute("data-suggestions", '["Explain this example"]');
  });

  it("shows a compact attachment for page context sent by an external app", async () => {
    const onClearContext = jest.fn();
    const context = { contextId: "context-1", appId: "example-app", sessionId: "browser-session",
        schemaVersion: "1.0", route: "/digest", payloadSizeBytes: 100,
        validationStatus: "accepted", createdAt: "2026-01-01T00:00:00.000Z",
        expiresAt: "2026-01-01T00:10:00.000Z", title: "Today's digest",
        summary: "The saved digest is included with your question." } as const;
    const props = { appId: "example-app", appName: "Example App", assistantAgentId: "agent-example", onClearContext, open: true, onOpenChange: jest.fn() };
    const view = render(<AgenticAppAssistantOverlay {...props} activeContext={context} />);

    const attachment = screen.getByRole("note", { name: "Attached page context" });
    expect(attachment).toHaveTextContent("Today's digest");
    expect(attachment).toHaveTextContent("The saved digest is included with your question.");
    expect(await screen.findByTestId("chat-panel")).toHaveAttribute("data-context", expect.stringContaining('"route":"/digest"'));
    fireEvent.click(screen.getByRole("button", { name: "Clear context" }));
    expect(onClearContext).toHaveBeenCalledTimes(1);
    view.rerender(<AgenticAppAssistantOverlay {...props} activeContext={null} />);
    expect(screen.queryByRole("note", { name: "Attached page context" })).not.toBeInTheDocument();
    expect(screen.getByTestId("chat-panel")).toHaveAttribute("data-context", "{}");
  });

  it("resizes the popup to the available viewport", async () => {
    renderExampleOverlay();
    await screen.findByTestId("chat-panel");
    const panel = screen.getByRole("dialog");
    const container = panel.parentElement as HTMLElement;
    const handle = screen.getByRole("button", { name: "Resize Ask Example assistant" });
    jest.spyOn(panel, "getBoundingClientRect").mockReturnValue({ width: 720, height: 780 } as DOMRect);
    jest.spyOn(container, "getBoundingClientRect").mockReturnValue({ width: 1500, height: 1300 } as DOMRect);
    Object.defineProperty(handle, "setPointerCapture", { value: jest.fn() });
    Object.defineProperty(handle, "hasPointerCapture", { value: () => true });
    Object.defineProperty(handle, "releasePointerCapture", { value: jest.fn() });

    const pointer = (type: string, x: number, y: number) => {
      const event = new Event(type, { bubbles: true });
      Object.assign(event, { button: 0, pointerId: 1, clientX: x, clientY: y });
      fireEvent(handle, event);
    };
    pointer("pointerdown", 100, 100);
    pointer("pointermove", -1000, -1000);
    expect(panel).toHaveStyle({ width: "min(1500px, 100%)" });
    expect(Number.parseInt(panel.style.height.match(/\d+/)?.[0] ?? "0", 10)).toBeGreaterThan(940);
    pointer("pointerup", -1000, -1000);
    expect(document.body.style.cursor).toBe("");
  });

  it("dismisses conversation actions on the first Escape and the assistant on the next", async () => {
    const onOpenChange = jest.fn();
    render(<AgenticAppAssistantOverlay appId="example-app" appName="Example App" assistantAgentId="agent-example"
      activeContext={null} onClearContext={jest.fn()} open onOpenChange={onOpenChange} />);
    await screen.findByTestId("chat-panel");
    fireEvent.click(screen.getByRole("button", { name: "Conversation actions" }));
    await screen.findByRole("button", { name: "Start new assistant chat" });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("button", { name: "Start new assistant chat" })).toBeNull();
    expect(onOpenChange).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("retains server ownership and read-only access when restoring a shared deep link", async () => {
    const restore = mockRestoreConversation.getMockImplementation()!;
    mockRestoreConversation.mockImplementationOnce(async (...args: unknown[]) => {
      const result = await restore(...args);
      return { saved: { ...result.saved, owner_id: "owner@example.test", access_level: "shared_readonly" } };
    });
    window.history.replaceState(null, "", "/example?assistant_chat=shared-chat");
    renderExampleOverlay();
    expect(await screen.findByTestId("chat-panel")).toHaveAttribute("data-read-only", "true");
    expect(mockChatStoreState.conversations.find(item => item.id === "shared-chat"))
      .toMatchObject({ owner_id: "owner@example.test", accessLevel: "shared_readonly" });
  });

  it("keeps conversation actions closed when reopening the assistant", async () => {
    const props = { appId: "example-app", appName: "Example App", assistantAgentId: "agent-example",
      activeContext: null, onClearContext: jest.fn(), onOpenChange: jest.fn() };
    const { rerender } = render(<AgenticAppAssistantOverlay {...props} open />);
    await screen.findByTestId("chat-panel");
    fireEvent.click(screen.getByRole("button", { name: "Conversation actions" }));
    await screen.findByRole("button", { name: "Start new assistant chat" });
    await act(async () => rerender(<AgenticAppAssistantOverlay {...props} open={false} />));
    rerender(<AgenticAppAssistantOverlay {...props} open />);
    await screen.findByTestId("chat-panel");
    expect(screen.queryByRole("button", { name: "Start new assistant chat" })).toBeNull();
  });

  it.each([undefined, { agentic_app_id: "secondary-app" }, { agentic_app_id: "example-app" }])(
    "rejects deep links without a complete matching app binding: %j", async metadata => {
      window.history.replaceState(null, "", "/example?assistant_chat=other-chat");
      mockRestoreConversation.mockResolvedValue({ saved: { _id: "other-chat", metadata,
        participants: [{ type: "agent", id: "agent-example" }] } });
      renderExampleOverlay();
      expect(await screen.findByRole("alert")).toHaveTextContent("not bound to this app");
      expect(screen.queryByTestId("chat-panel")).toBeNull();
      expect(useChatStore.setState).not.toHaveBeenCalled();
      expect(mockSetActiveConversation).not.toHaveBeenCalled();
      expect(mockCreateConversation).not.toHaveBeenCalled();
    },
  );

  it("restores a changed deep link while mounted and hides the old chat during validation", async () => {
    window.history.replaceState(null, "", "/example?assistant_chat=chat-a");
    const view = renderExampleOverlay();
    await waitFor(() => expect(screen.getByTestId("chat-panel")).toHaveAttribute("data-conversation-id", "chat-a"));
    const restore = mockRestoreConversation.getMockImplementation()!;
    let finish!: () => void;
    mockRestoreConversation.mockImplementationOnce((...args: unknown[]) => new Promise(resolve => {
      finish = () => { void restore(...args).then(resolve); };
    }));
    window.history.pushState(null, "", "/example?assistant_chat=chat-b");
    view.rerender(exampleOverlay());
    expect(screen.queryByTestId("chat-panel")).toBeNull();
    expect(screen.queryByRole("button", { name: "Clear assistant chat" })).not.toBeInTheDocument();
    await act(async () => { finish(); });
    await waitFor(() => expect(screen.getByTestId("chat-panel")).toHaveAttribute("data-conversation-id", "chat-b"));
    expect(mockCreateConversation).not.toHaveBeenCalled();
  });

  it("reports a denied changed deep link without showing the previous chat, then accepts another link", async () => {
    window.history.replaceState(null, "", "/example?assistant_chat=chat-a");
    const view = renderExampleOverlay();
    await screen.findByTestId("chat-panel");
    mockRestoreConversation.mockRejectedValueOnce(new Error("Conversation access denied"));
    window.history.pushState(null, "", "/example?assistant_chat=denied-chat");
    view.rerender(exampleOverlay());
    expect(await screen.findByRole("alert")).toHaveTextContent("access denied");
    expect(screen.queryByTestId("chat-panel")).toBeNull();
    window.history.pushState(null, "", "/example?assistant_chat=chat-c");
    view.rerender(exampleOverlay());
    await waitFor(() => expect(screen.getByTestId("chat-panel")).toHaveAttribute("data-conversation-id", "chat-c"));
    expect(mockCreateConversation).not.toHaveBeenCalled();
  });

  it("ignores a late restoration after navigation selects a newer deep link", async () => {
    const restore = mockRestoreConversation.getMockImplementation()!;
    let finish!: () => void;
    mockRestoreConversation.mockImplementationOnce((...args: unknown[]) => new Promise(resolve => {
      finish = () => { void restore(...args).then(resolve); };
    }));
    window.history.replaceState(null, "", "/example?assistant_chat=chat-a");
    const view = renderExampleOverlay();
    window.history.pushState(null, "", "/example?assistant_chat=chat-b");
    view.rerender(exampleOverlay());
    await waitFor(() => expect(screen.getByTestId("chat-panel")).toHaveAttribute("data-conversation-id", "chat-b"));
    await act(async () => { finish(); });
    expect(screen.getByTestId("chat-panel")).toHaveAttribute("data-conversation-id", "chat-b");
    expect(mockChatStoreState.activeConversationId).toBe("chat-b");
  });

  it("clears a failed deep-link error when a valid history selection succeeds", async () => {
    window.history.replaceState(null, "", "/example?assistant_chat=denied-chat");
    const history = makeConversation("history-chat", "2026-01-01");
    history.messages.push({ id: "example-message", role: "user", content: "Example question", timestamp: new Date("2026-01-01") });
    mockChatStoreState.conversations = [history];
    mockRestoreConversation.mockRejectedValueOnce(new Error("Access denied"));
    renderExampleOverlay();
    await screen.findByRole("alert");
    fireEvent.mouseDown(screen.getByRole("tab", { name: "History" }));
    fireEvent.click(await screen.findByRole("button", { name: "Example App Assistant" }));
    await waitFor(() => expect(screen.getByTestId("chat-panel")).toHaveAttribute("data-conversation-id", "history-chat"));
    expect(screen.queryByText("Access denied")).toBeNull();
  });

  it("revalidates changed legacy aliases and hides the selected chat for conflicting links", async () => {
    const overlay = () => <AgenticAppAssistantOverlay appId="example-app" appName="Example App"
      assistantAgentId="agent-example" activeContext={null} onClearContext={jest.fn()} open onOpenChange={jest.fn()}
      options={{ version: "1.0", legacyConversationQueryParams: ["legacy_chat"] }} />;
    window.history.replaceState(null, "", "/example?legacy_chat=chat-a");
    const view = render(overlay());
    await waitFor(() => expect(screen.getByTestId("chat-panel")).toHaveAttribute("data-conversation-id", "chat-a"));
    expect(window.location.search).toBe("?assistant_chat=chat-a");
    window.history.pushState(null, "", "/example?legacy_chat=chat-b");
    view.rerender(overlay());
    await waitFor(() => expect(screen.getByTestId("chat-panel")).toHaveAttribute("data-conversation-id", "chat-b"));
    window.history.pushState(null, "", "/example?assistant_chat=chat-a&legacy_chat=chat-b");
    view.rerender(overlay());
    expect(await screen.findByRole("alert")).toHaveTextContent("conflicting assistant conversation link");
    expect(screen.queryByTestId("chat-panel")).toBeNull();
    expect(mockCreateConversation).not.toHaveBeenCalled();
  });

  it("passes validated app context into the chat panel and restores the prior chat", async () => {
    const { unmount } = render(
      <AgenticAppAssistantOverlay
        appId="example-app"
        appName="Example App"
        activeContext={{
          contextId: "context-1",
          appId: "example-app",
          sessionId: "browser-session",
          schemaVersion: "1.0",
          route: "/reports",
          payloadSizeBytes: 100,
          validationStatus: "accepted",
          createdAt: "2026-01-01T00:00:00.000Z",
          expiresAt: "2026-01-01T00:10:00.000Z",
          title: "Current report",
        }}
        onClearContext={jest.fn()}
        assistantAgentId="agent-example"
        open
        onOpenChange={jest.fn()}
      />,
    );

    expect(await screen.findByTestId("chat-panel")).toHaveAttribute(
      "data-context",
      expect.stringContaining('"appId":"example-app"'),
    );
    fireEvent.click(screen.getByRole("button", { name: "Conversation actions" }));
    expect(screen.queryByRole("button", { name: "Clear context" })).not.toBeInTheDocument();

    unmount();
    await waitFor(() => {
      expect(mockSetActiveConversation).toHaveBeenCalledWith("previous-conversation");
    });
  });

  it("shows Chat when an app opens a new draft from History", async () => {
    const props = { appId: "example-app", appName: "Example App", assistantAgentId: "agent-example",
      activeContext: null, onClearContext: jest.fn(), open: true, onOpenChange: jest.fn() };
    const { rerender } = render(<AgenticAppAssistantOverlay {...props} />);
    await screen.findByTestId("chat-panel");
    fireEvent.mouseDown(screen.getByRole("tab", { name: "History", exact: true }));
    expect(screen.getByTestId("chat-panel").closest('[role="tabpanel"]')).toHaveAttribute("data-state", "inactive");
    rerender(<AgenticAppAssistantOverlay {...props} composerDraft={{ id: "source-2", text: "Find the source" }} />);
    expect(await screen.findByTestId("chat-panel")).toHaveAttribute("data-draft", "Find the source");
    expect(screen.getByRole("tab", { name: "Chat", exact: true })).toHaveAttribute("aria-selected", "true");
  });

  it("retains a requested draft while the assistant conversation loads", async () => {
    let resolve!: (id: string) => void;
    mockCreateConversation.mockImplementation(() => new Promise<string>((done) => { resolve = done; }));
    render(<AgenticAppAssistantOverlay appId="example" appName="Example" activeContext={null}
      onClearContext={jest.fn()} assistantAgentId="agent-example" open onOpenChange={jest.fn()}
      composerDraft={{ id: "source-1", text: "Find the instance source" }} />);
    await waitFor(() => expect(mockCreateConversation).toHaveBeenCalled());
    expect(screen.queryByTestId("chat-panel")).not.toBeInTheDocument();
    resolve("assistant-conversation");
    expect(await screen.findByTestId("chat-panel")).toHaveAttribute("data-draft", "Find the instance source");
  });

  it("restores the latest matching app conversation from chat history", async () => {
    mockChatStoreState.conversations = [
      makeConversation("older", "2026-01-01T00:00:00.000Z"),
      makeConversation("latest", "2026-02-01T00:00:00.000Z"),
    ];

    renderExampleOverlay();

    expect(await screen.findByTestId("chat-panel")).toHaveAttribute(
      "data-conversation-id",
      "latest",
    );
    expect(mockCreateConversation).not.toHaveBeenCalled();
    expect(mockLoadMessagesFromServer).toHaveBeenCalledWith("latest", { force: true });
  });

  it("shows a failed New chat action instead of silently leaving the old panel", async () => {
    mockCreateConversation.mockResolvedValueOnce("assistant-conversation").mockRejectedValueOnce(new Error("New chat unavailable"));
    renderExampleOverlay(); await screen.findByTestId("chat-panel");
    fireEvent.click(action("Start new assistant chat"));
    expect(await screen.findByRole("alert")).toHaveTextContent("New chat unavailable");
    expect(screen.queryByTestId("chat-panel")).toBeNull();
  });

  it("creates a fresh bound conversation for each explicit new-chat link without restoring history", async () => {
    mockFindConversation.mockResolvedValue(makeConversation("old-app-chat", "2026-01-01"));
    mockCreateConversation.mockResolvedValueOnce("fresh-a").mockResolvedValueOnce("fresh-b");
    window.history.replaceState(null, "", "/example?assistant_chat=new");
    const props = { appId: "example-app", appName: "Example App", activeContext: null,
      onClearContext: jest.fn(), assistantAgentId: "agent-example", open: true, onOpenChange: jest.fn() };
    const { rerender } = render(<AgenticAppAssistantOverlay {...props} />);
    await waitFor(() => expect(screen.getByTestId("chat-panel")).toHaveAttribute("data-conversation-id", "fresh-a"));
    expect(window.location.search).toBe("?assistant_chat=fresh-a");
    expect(mockCreateConversation).toHaveBeenCalledWith("agent-example", expect.objectContaining({
      activate: false, metadata: expect.objectContaining({ agentic_app_id: "example-app", agentic_app_agent_id: "agent-example" }),
    }));
    rerender(<AgenticAppAssistantOverlay {...props} />);
    window.history.pushState(null, "", "/example?assistant_chat=new");
    rerender(<AgenticAppAssistantOverlay {...props} />);
    await waitFor(() => expect(screen.getByTestId("chat-panel")).toHaveAttribute("data-conversation-id", "fresh-b"));
    expect(mockFindConversation).not.toHaveBeenCalled();
    expect(mockRestoreConversation).not.toHaveBeenCalled();
    expect(mockDeleteConversation).not.toHaveBeenCalled();
    expect(mockCreateConversation).toHaveBeenCalledTimes(2);
  });

  it("keeps a completed fresh request stable while Next navigation still exposes the old query", async () => {
    mockSearchSnapshot = "assistant_chat=new";
    window.history.replaceState(null, "", "/example?assistant_chat=new");
    const props = { appId: "example-app", appName: "Example App", activeContext: null,
      onClearContext: jest.fn(), assistantAgentId: "agent-example", open: true, onOpenChange: jest.fn() };
    const { rerender } = render(<AgenticAppAssistantOverlay {...props} />);
    expect(await screen.findByTestId("chat-panel")).toHaveAttribute("data-conversation-id", "assistant-conversation");
    expect(window.location.search).toBe("?assistant_chat=assistant-conversation");
    await act(async () => { await Promise.resolve(); });
    expect(mockCreateConversation).toHaveBeenCalledTimes(1);
    expect(mockSetActiveConversation.mock.calls.length).toBeLessThan(5);
    mockSearchSnapshot = null;
    rerender(<AgenticAppAssistantOverlay {...props} />);
    await act(async () => { await Promise.resolve(); });
    mockCreateConversation.mockResolvedValueOnce("second-conversation");
    window.history.pushState(null, "", "/example?assistant_chat=new");
    rerender(<AgenticAppAssistantOverlay {...props} />);
    await waitFor(() => expect(screen.getByTestId("chat-panel")).toHaveAttribute("data-conversation-id", "second-conversation"));
    expect(mockCreateConversation).toHaveBeenCalledTimes(2);
  });

  it("starts a new chat while retaining the prior conversation in history", async () => {
    mockCreateConversation
      .mockResolvedValueOnce("assistant-conversation")
      .mockResolvedValueOnce("new-assistant-conversation");
    renderExampleOverlay();
    await screen.findByTestId("chat-panel");

    fireEvent.click(action("Start new assistant chat"));

    await waitFor(() => {
      expect(screen.getByTestId("chat-panel")).toHaveAttribute(
        "data-conversation-id",
        "new-assistant-conversation",
      );
    });
    expect(mockDeleteConversation).not.toHaveBeenCalled();
  });

  it.each(["initialization", "new"])("does not steal selection after close during %s", async (operation) => {
    let finish: (id: string) => void = () => undefined;
    const pending = new Promise<string>((resolve) => { finish = resolve; });
    const props = {
      appId: "example-app", appName: "Example App", activeContext: null,
      onClearContext: jest.fn(), assistantAgentId: "agent-example", onOpenChange: jest.fn(),
    };
    if (operation === "initialization") mockCreateConversation.mockReturnValueOnce(pending);
    const { rerender } = render(<AgenticAppAssistantOverlay {...props} open />);
    if (operation === "initialization") {
      expect(action("Start new assistant chat")).toBeDisabled();
    }
    if (operation !== "initialization") {
      await screen.findByTestId("chat-panel");
      mockCreateConversation.mockReturnValueOnce(pending);
      fireEvent.click(action("Start new assistant chat"));
    }
    await act(async () => { await Promise.resolve(); });
    rerender(<AgenticAppAssistantOverlay {...props} open={false} />);
    mockChatStoreState.activeConversationId = "user-selected-chat";
    mockSetActiveConversation.mockClear();
    await act(async () => { finish("late-assistant-chat"); });
    expect(mockSetActiveConversation).not.toHaveBeenCalled();
    expect(mockChatStoreState.activeConversationId).toBe("user-selected-chat");
  });

  it("does not reuse another app's conversation when both apps share an agent", async () => {
    const props = {
      appName: "Example App", activeContext: null, onClearContext: jest.fn(),
      assistantAgentId: "agent-example", onOpenChange: jest.fn(), open: true,
    };
    mockCreateConversation.mockResolvedValueOnce("first-app-chat").mockResolvedValueOnce("second-app-chat");
    const { rerender } = render(<AgenticAppAssistantOverlay {...props} appId="example-app" />);
    await waitFor(() => expect(screen.getByTestId("chat-panel")).toHaveAttribute("data-conversation-id", "first-app-chat"));
    rerender(<AgenticAppAssistantOverlay {...props} appId="secondary-app" />);
    await waitFor(() => expect(screen.getByTestId("chat-panel")).toHaveAttribute("data-conversation-id", "second-app-chat"));
    expect(mockFindConversation).toHaveBeenLastCalledWith([], "secondary-app", "agent-example", undefined);
  });

  it("retries a failed initialization when the assistant is reopened", async () => {
    const props = {
      appId: "example-app", appName: "Example App", activeContext: null,
      onClearContext: jest.fn(), assistantAgentId: "agent-example", onOpenChange: jest.fn(),
    };
    mockFindConversation.mockRejectedValueOnce(new Error("History unavailable"));
    const { rerender } = render(<AgenticAppAssistantOverlay {...props} open />);
    await screen.findByText("History unavailable");
    rerender(<AgenticAppAssistantOverlay {...props} open={false} />);
    rerender(<AgenticAppAssistantOverlay {...props} open />);
    expect(await screen.findByTestId("chat-panel")).toHaveAttribute("data-conversation-id", "assistant-conversation");
    expect(mockFindConversation).toHaveBeenCalledTimes(2);
  });

  it("opens the selected conversation in a new full-page chat tab", async () => {
    renderExampleOverlay();
    await screen.findByTestId("chat-panel");
    const link = screen.getByRole("link", { name: "Open in chat (new tab)" });
    expect(link).toHaveAttribute("href", "/chat/assistant-conversation");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(mockCreateConversation).toHaveBeenCalledTimes(1);
  });

  it("keeps the shared chat opaque while applying text size preferences", async () => {
    const view = renderExampleOverlay();
    await screen.findByTestId("chat-panel");
    expect(screen.getByRole("dialog")).toHaveClass("bg-background");
    act(() => { applyAssistantFontScale("large"); localStorage.setItem("agentic-app-assistant-glass", "true"); });
    expect(document.querySelector('[style*="--text-sm"]')).toHaveStyle({ "--text-sm": "1rem" });
    expect(screen.getByRole("dialog")).not.toHaveClass("backdrop-blur-3xl");
    view.unmount();
    renderExampleOverlay();
    await screen.findByTestId("chat-panel");
    expect(document.querySelector('[style*="--text-sm"]')).toHaveStyle({ "--text-sm": "1rem" });
    fireEvent.click(screen.getByRole("button", { name: "Conversation actions" }));
    expect(screen.queryByLabelText("Assistant text size")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /translucent assistant mode/ })).not.toBeInTheDocument();
  });

});

function renderExampleOverlay() {
  return render(exampleOverlay());
}

function exampleOverlay() {
  return (
    <AgenticAppAssistantOverlay
      appId="example-app"
      appName="Example App"
      assistantLabel="Ask Example"
      assistantAgentName="Example Assistant"
      activeContext={null}
      onClearContext={jest.fn()}
      assistantAgentId="agent-example"
      open
      onOpenChange={jest.fn()}
    />
  );
}

function makeConversation(id: string, updatedAt: string): Conversation {
  return {
    id,
    title: "Example App Assistant",
    createdAt: new Date(updatedAt),
    updatedAt: new Date(updatedAt),
    messages: [],
    streamEvents: [],
    participants: [{ type: "agent", id: "agent-example" }],
    metadata: {
      conversation_surface: "agentic-app",
      agentic_app_id: "example-app",
      agentic_app_agent_id: "agent-example",
    },
  };
}
