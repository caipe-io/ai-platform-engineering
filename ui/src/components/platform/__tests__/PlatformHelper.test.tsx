import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ReadableStream } from "node:stream/web";

import { ChatPanel } from "@/components/chat/DynamicAgentChatPanel";
import { platformChangeReviewEvent } from "@/lib/platform-mcp/proposal-events";
import { createStreamEvent } from "@/lib/streaming/types";
import { createEphemeralChatStore, useChatStore } from "@/store/chat-store";
import { PlatformHelper } from "../PlatformHelper";

jest.mock("next/navigation", () => ({
  usePathname: () => window.location.pathname,
  useRouter: () => ({ push: jest.fn(), prefetch: jest.fn() }),
}));
jest.mock("@/components/shared/timeline/MarkdownRenderer", () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}));
jest.mock("next-auth/react", () => ({ useSession: () => ({ data: null }) }));
jest.mock("@/components/ui/toast", () => ({ useToast: () => ({ toast: jest.fn() }) }));
jest.mock("@/store/feature-flag-store", () => ({
  useFeatureFlagStore: (select: (state: unknown) => unknown) => select({
    flags: { autoScroll: false }, initialize: jest.fn(),
  }),
}));

const fetchSpy = jest.spyOn(globalThis, "fetch");
const changeId = "chg_00112233-4455-4677-8899-aabbccddeeff";
const changeEndpoint = `/api/platform/changes/${changeId}`;
const proposal = {
  change_id: changeId,
  kind: "agent",
  operation: "update",
  resource_id: "example-agent",
  status: "pending",
  reason: "Specify how to summarize requests.",
  diff: { system_prompt: { before: "Summarize each request.", after: "Summarize each request in one sentence." } },
};

function fakeStream(queueResponse = true) {
  let writer!: import("node:stream/web").ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(controller) { writer = controller; } });
  const response = {
    ok: true, headers: new Headers({ "content-type": "text/event-stream" }), body,
  } as unknown as Response;
  if (queueResponse) fetchSpy.mockResolvedValueOnce(response);
  return {
    response,
    send(type: string, value: Record<string, unknown> = {}) {
      writer.enqueue(new TextEncoder().encode("event: " + type + "\ndata: " + JSON.stringify({ type, ...value }) + "\n\n"));
    },
    finish() {
      this.send("RUN_FINISHED");
      writer.close();
    },
    pause(id: string, interruptId = "example-review") {
      this.send("RUN_FINISHED", {
        outcome: "interrupt",
        interrupt: {
          id: interruptId, reason: "tool_approval",
          payload: { tool_name: "platform_change_review", tool_args: { change_id: id }, allowed_decisions: ["approve", "reject"] },
        },
      });
      writer.close();
    },
  };
}

beforeEach(() => {
  Object.defineProperties(HTMLDialogElement.prototype, {
    show: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
  Element.prototype.scrollIntoView = jest.fn();
  URL.createObjectURL = jest.fn(() => "blob:example-preview");
  URL.revokeObjectURL = jest.fn();
});

it("shows the saved conversation title beside the helper name", async () => {
  const turn = fakeStream();
  fetchSpy.mockResolvedValueOnce(fakeJson({ title: "Release Checklist" }));
  render(<PlatformHelper pathname="/" />);

  fireEvent.click(screen.getByRole("button", { name: "CAIPE Helper" }));
  const dialog = screen.getByRole("dialog", { name: "CAIPE Helper" });
  const input = within(dialog).getByRole("textbox", { name: "Ask CAIPE" });
  fireEvent.change(input, { target: { value: "How can I prepare a release checklist?" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
  await act(async () => { turn.finish(); });

  expect(await within(dialog).findByText("Release Checklist")).toBeInTheDocument();
  expect(dialog).toHaveAccessibleDescription("Release Checklist");
  expect(fetchSpy).toHaveBeenLastCalledWith(expect.stringMatching(/\/history\/[^?]+\?view=title$/), expect.anything());
});

afterEach(() => {
  fetchSpy.mockReset();
  useChatStore.setState({ activeConversationId: null, pendingMessage: null });
  window.history.replaceState({}, "", "/");
  sessionStorage.clear();
});

it("applies and discards consecutive paused proposals without adding a user turn", async () => {
  const first = fakeStream(false);
  const next = fakeStream(false);
  const last = fakeStream(false);
  const secondId = "chg_10112233-4455-4677-8899-aabbccddeeff";
  const secondEndpoint = `/api/platform/changes/${secondId}`;
  fetchSpy.mockImplementation(async (request, init) => {
    switch (request) {
      case changeEndpoint: return fakeJson({ data: proposal });
      case `${changeEndpoint}/apply`: return fakeJson({ data: { ...proposal, status: "applied" } });
      case secondEndpoint: return fakeJson({ data: { ...proposal, change_id: secondId, kind: "rag_collection" } });
      case `${secondEndpoint}/cancel`: return fakeJson({ data: { change_id: secondId, status: "cancelled" } });
      case "/api/platform/helper": {
        const turn = JSON.parse(String(init?.body));
        return turn.resume_change_id === changeId ? next.response :
          turn.resume_change_id === secondId ? last.response : first.response;
      }
      default: return fakeJson({ title: "Example chat" });
    }
  });
  render(<PlatformHelper pathname="/" />);
  fireEvent.click(screen.getByRole("button", { name: "CAIPE Helper" }));
  const dialog = screen.getByRole("dialog", { name: "CAIPE Helper" });
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Ask CAIPE" }),
    { target: { value: "Copy the example agent and add a knowledge collection." } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Send message" }));
  await act(async () => {
    first.send("TEXT_MESSAGE_CONTENT", { delta: "I found the example agent." });
    first.send("TOOL_CALL_START", { toolCallId: "proposal", toolCallName: "propose_platform_change" });
    first.send("TOOL_CALL_RESULT", { tool_call_id: "proposal",
      content: JSON.stringify({ change_id: changeId, status: "pending" }),
    });
    first.send("TOOL_CALL_END", { toolCallId: "proposal" });
  });
  expect(within(dialog).queryByRole("button", { name: "Apply change" })).not.toBeInTheDocument();
  await act(async () => { first.pause(changeId); });
  const apply = await within(dialog).findByRole("button", { name: "Apply change" });
  const firstReview = within(dialog).getByRole("region", { name: "Review proposed change" });
  const introduction = within(dialog).getByText("I found the example agent.");
  expect(introduction.compareDocumentPosition(firstReview) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const turns = () => fetchSpy.mock.calls.filter(([url]) => url === "/api/platform/helper");
  fireEvent.click(apply);
  await waitFor(() => expect(turns()).toHaveLength(2));
  const [initial, continuation] = turns().map(([, init]) => JSON.parse(String(init?.body)));
  expect(continuation).toEqual({
    conversation_id: initial.conversation_id, turn_id: initial.turn_id, resume_change_id: changeId, page_id: "/",
  });
  await act(async () => {
    next.send("TOOL_CALL_START", { toolCallId: "collection-lookup", toolCallName: "list_platform_resources" });
    next.send("TOOL_CALL_END", { toolCallId: "collection-lookup" });
    next.send("TEXT_MESSAGE_CONTENT", { delta: "I can prepare the collection next." });
    next.pause(secondId, "second-review");
  });
  const discard = await within(dialog).findByRole("button", { name: "Discard proposal" });
  const [, secondReview] = within(dialog).getAllByRole("region", { name: "Review proposed change" });
  const collectionTool = within(dialog).getByText("list_platform_resources", { exact: true });
  const followUp = within(dialog).getByText(/I can prepare the collection next\./);
  expect(firstReview.compareDocumentPosition(collectionTool) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(collectionTool.compareDocumentPosition(followUp) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(followUp.compareDocumentPosition(secondReview) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(introduction).toBeVisible();
  expect(within(firstReview).getByRole("button", { name: "Show changes" })).toHaveAttribute("aria-expanded", "false");
  expect(within(dialog).queryByRole("button", { name: "Continue conversation" })).not.toBeInTheDocument();
  fireEvent.click(discard);
  await waitFor(() => expect(turns()).toHaveLength(3));
  expect(JSON.parse(String(turns()[2][1]?.body))).toEqual({ ...continuation, resume_change_id: secondId });
  await act(async () => {
    last.send("TEXT_MESSAGE_CONTENT", { delta: "The collection was discarded." });
    last.finish();
  });
  const completion = await within(dialog).findByText(/The collection was discarded\./);
  expect(completion).toBeVisible();
  expect(secondReview.compareDocumentPosition(completion) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(within(secondReview).getByRole("button", { name: "Show changes" })).toHaveAttribute("aria-expanded", "false");
  expect(within(dialog).getAllByText("Copy the example agent and add a knowledge collection.")).toHaveLength(1);
  expect(within(dialog).queryByText(/check the result of proposal/i)).not.toBeInTheDocument();
  expect(fetchSpy.mock.calls.filter(([url]) => url === `${changeEndpoint}/apply`)).toHaveLength(1);
  expect(fetchSpy.mock.calls.filter(([url]) => url === `${secondEndpoint}/cancel`)).toHaveLength(1);
});

it("resumes the native chat's original paused message through the stream gateway", async () => {
  const conversation = createEphemeralChatStore();
  const id = await conversation.getState().createConversation("example-agent");
  const turnId = "turn-original";
  const userMessage = conversation.getState().addMessage(id, { role: "user", content: "Change the example prompt." }, turnId);
  const assistantMessage = conversation.getState().addMessage(id, {
    role: "assistant", content: "The prompt change is ready for review.", isFinal: false, turnStatus: "waiting_for_input",
    streamEvents: [
      createStreamEvent("content", { text: "The prompt change is ready for review.", namespace: [] }),
      platformChangeReviewEvent("example-review", { change_id: changeId })!,
    ],
  }, turnId);
  const resumed = fakeStream(false);
  fetchSpy.mockImplementation(async request => {
    if (request === changeEndpoint) return fakeJson({ data: { ...proposal, status: "applied" } });
    if (request === "/api/v1/chat/stream/resume") return resumed.response;
    return { ok: false, status: 404, json: async () => ({ success: false }) } as Response;
  });

  render(<ChatPanel agentId="example-agent" chatStore={conversation} conversationId={id} />);
  fireEvent.click(await screen.findByRole("button", { name: "Continue conversation" }));
  const request = fetchSpy.mock.calls.find(([url]) => url === "/api/v1/chat/stream/resume");
  expect(JSON.parse(String(request?.[1]?.body))).toMatchObject({
    conversation_id: id, turn_id: turnId, agent_id: "example-agent",
    resume_data: JSON.stringify({ type: "platform_change", change_id: changeId }),
  });
  await act(async () => {
    resumed.send("TOOL_CALL_START", { toolCallId: "read-applied", toolCallName: "get_platform_change" });
    resumed.send("TOOL_CALL_END", { toolCallId: "read-applied" });
    resumed.send("TEXT_MESSAGE_CONTENT", { delta: "The approved prompt is ready." });
    resumed.finish();
  });
  const preReview = screen.getByText("The prompt change is ready for review.");
  const review = screen.getByRole("region", { name: "Review proposed change" });
  const tool = screen.getByText("get_platform_change", { exact: true });
  const answer = await screen.findByText(/The approved prompt is ready\./);
  expect(answer).toBeVisible();
  expect(preReview.compareDocumentPosition(review) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(review.compareDocumentPosition(tool) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(tool.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(conversation.getState().conversations[0].messages).toMatchObject([
    { id: userMessage, turnId },
    { id: assistantMessage, turnId, isFinal: true, turnStatus: "done" },
  ]);
  expect(screen.queryByRole("button", { name: "Continue conversation" })).not.toBeInTheDocument();
  expect(fetchSpy.mock.calls
    .filter(([url, init]) => init?.method === "POST" && url !== "/api/v1/chat/stream/status")
    .map(([url]) => url)).toEqual([
    "/api/v1/chat/stream/resume",
  ]);
});

it("uses click-through styled tips for the helper controls in both panel sizes", () => {
  render(<PlatformHelper pathname="/" />);
  const launcher = screen.getByRole("button", { name: "CAIPE Helper" });
  fireEvent.focus(launcher);
  expect(screen.getByRole("tooltip")).toHaveTextContent("CAIPE Helper");
  expect(launcher).not.toHaveAttribute("title");
  fireEvent.blur(launcher);
  fireEvent.click(launcher);
  const dialog = screen.getByRole("dialog", { name: "CAIPE Helper" });
  const controls = within(dialog).getByRole("navigation", { name: "Helper controls" });

  function expectTip(label: string) {
    const button = within(controls).getByRole("button", { name: label });
    expect(button).not.toHaveAttribute("title");
    fireEvent.focus(button);
    const tip = within(dialog).getByRole("tooltip", { name: label });
    expect(tip).toHaveClass("pointer-events-none");
    fireEvent.blur(button);
    return button;
  }

  expectTip("New chat");
  expectTip("Close helper");
  fireEvent.click(expectTip("Expand helper"));
  expect(dialog).toHaveAttribute("aria-modal", "true");
  fireEvent.click(expectTip("Collapse helper"));
  expect(dialog).not.toHaveAttribute("aria-modal");
});

it("streams the standard agent timeline and keeps it across panel sizes without changing the main chat", async () => {
  window.history.replaceState({}, "", "/dynamic-agents?agent=example-agent&ignored=example-value");
  useChatStore.setState({ activeConversationId: "main-chat", pendingMessage: "Main chat draft" });
  const firstTurn = fakeStream();
  fetchSpy.mockResolvedValueOnce(fakeJson({ data: proposal }));
  render(<PlatformHelper pathname="/dynamic-agents" />);
  fireEvent.click(screen.getByRole("button", { name: "CAIPE Helper" }));
  const dialog = screen.getByRole("dialog", { name: "CAIPE Helper" });
  expect(within(dialog).getByRole("heading", { name: "Let's get agent-ing" })).toBeInTheDocument();
  expect(within(dialog).queryByText(/can make mistakes/i)).not.toBeInTheDocument();
  const connect = within(dialog).getByRole("link", { name: /Connect a client/ });
  expect(connect).toHaveAttribute("href", "/settings/connect");
  expect(connect.closest("nav")).toBe(within(dialog).getByRole("button", { name: "Expand helper" }).closest("nav"));
  fireEvent.focus(connect);
  expect(within(dialog).getByRole("tooltip")).toHaveTextContent("Connect Codex, Claude Code, or OpenCode to manage CAIPE.");

  const composer = within(dialog).getByRole("textbox", { name: "Ask CAIPE" });
  fireEvent.change(composer, { target: { value: "Change this prompt." } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));

  fireEvent.click(within(dialog).getByRole("button", { name: "Expand helper" }));
  expect(dialog).toHaveAttribute("aria-modal", "true");
  expect(within(dialog).getByRole("button", { name: "Collapse helper" })).toHaveFocus();
  expect(within(dialog).getByRole("textbox", { name: "Ask CAIPE" })).toBe(composer);
  expect(within(dialog).getByRole("button", { name: "Stop generating" })).toBeInTheDocument();

  await act(async () => {
    firstTurn.send("RUN_STARTED", { runId: "run-1" });
    firstTurn.send("TOOL_CALL_START", { toolCallId: "tool-1", toolCallName: "propose_platform_change" });
    firstTurn.send("TOOL_CALL_RESULT", { tool_call_id: "tool-1", content: JSON.stringify({ change_id: changeId }) });
    firstTurn.send("TOOL_CALL_END", { toolCallId: "tool-1" });
    firstTurn.send("TEXT_MESSAGE_CONTENT", { delta: "**Review** your agent prompt." });
    firstTurn.finish();
  });

  const review = await within(dialog).findByRole("region", { name: "Review proposed change" });
  expect(within(review).getByRole("region", { name: "System prompt changes" })).toHaveTextContent("Summarize each request in one sentence.");
  expect(within(review).getByRole("button", { name: "Apply change" })).toBeEnabled();
  expect(fetchSpy).toHaveBeenNthCalledWith(2, changeEndpoint, expect.objectContaining({ cache: "no-store" }));
  expect(within(dialog).getByRole("button", { name: "1 tool" })).toBeInTheDocument();
  expect(within(dialog).getByText("**Review** your agent prompt.")).toBeInTheDocument();

  fireEvent.click(within(dialog).getByRole("button", { name: "Collapse helper" }));
  expect(dialog).not.toHaveAttribute("aria-modal");
  expect(review).toBeInTheDocument();

  const [url, options] = fetchSpy.mock.calls[0];
  expect(url).toBe("/api/platform/helper");
  const request = JSON.parse(String(options?.body));
  expect(request).toEqual({
    conversation_id: expect.stringMatching(/^[a-f0-9-]{36}$/),
    turn_id: expect.stringMatching(/^turn-/),
    page_id: "/dynamic-agents",
    focused_resource: { kind: "agent", resource_id: "example-agent" },
    message: "Change this prompt.",
  });
  expect(useChatStore.getState()).toMatchObject({
    activeConversationId: "main-chat", pendingMessage: "Main chat draft", conversations: [],
  });

  const secondTurn = fakeStream();
  fireEvent.change(composer, { target: { value: "What's next?" } });
  fireEvent.keyDown(composer, { key: "Enter" });
  await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(3));
  expect(JSON.parse(String(fetchSpy.mock.calls[2][1]?.body))).toMatchObject({
    conversation_id: request.conversation_id, message: "What's next?",
  });
  await act(async () => { secondTurn.finish(); });
});

it("keeps the composer text after a failed admission", async () => {
  fetchSpy.mockResolvedValueOnce({
    ok: false,
    status: 503,
    headers: new Headers({ "content-type": "application/json" }),
    text: async () => JSON.stringify({ error: "The platform model is unavailable." }),
  } as Response);
  const log = jest.spyOn(console, "error").mockImplementation(() => {});
  try {
    render(<PlatformHelper pathname="/" />);
    fireEvent.click(screen.getByRole("button", { name: "CAIPE Helper" }));
    const composer = screen.getByRole("textbox", { name: "Ask CAIPE" });
    fireEvent.change(composer, { target: { value: "How do schedules work?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(composer).toHaveValue("How do schedules work?"));
    expect(await screen.findByText(/The platform model is unavailable/)).toBeInTheDocument();
  } finally {
    log.mockRestore();
  }
});

it("does not add a second launcher to an app assistant surface", () => {
  render(<PlatformHelper pathname="/apps/example-app" />);
  expect(screen.queryByRole("button", { name: "CAIPE Helper" })).not.toBeInTheDocument();
});

it("returns focus to the launcher on Escape and keeps the draft on reopen", () => {
  render(<PlatformHelper pathname="/" />);
  const launcher = screen.getByRole("button", { name: "CAIPE Helper" });
  fireEvent.click(launcher);
  const dialog = screen.getByRole("dialog", { name: "CAIPE Helper" });
  expect(launcher).toHaveAttribute("aria-controls", dialog.id);
  const composer = screen.getByRole("textbox", { name: "Ask CAIPE" });
  expect(within(dialog).getByRole("heading", { name: "CAIPE Helper" })).toHaveFocus();
  composer.focus();
  expect(composer).toHaveFocus();
  fireEvent.change(composer, { target: { value: "Unsent draft" } });
  fireEvent.keyDown(composer, { key: "Escape" });
  expect(screen.queryByRole("dialog", { name: "CAIPE Helper" })).not.toBeInTheDocument();
  expect(launcher).toHaveAttribute("aria-expanded", "false");
  expect(launcher).toHaveFocus();

  fireEvent.click(launcher);
  expect(screen.getByRole("textbox", { name: "Ask CAIPE" })).toHaveValue("Unsent draft");
  fireEvent.click(screen.getByRole("button", { name: "Expand helper" }));
  fireEvent(dialog, new Event("cancel", { cancelable: true }));
  expect(screen.queryByRole("dialog", { name: "CAIPE Helper" })).not.toBeInTheDocument();
  expect(launcher).toHaveFocus();
});

it("keeps the helper open on outside and backdrop clicks while retaining explicit dismissal", () => {
  render(<><button type="button">Outside control</button><PlatformHelper pathname="/" /></>);
  const launcher = screen.getByRole("button", { name: "CAIPE Helper" });
  fireEvent.click(launcher);
  const outside = screen.getByRole("button", { name: "Outside control" });
  fireEvent.mouseDown(outside);
  fireEvent.click(outside);
  expect(launcher).toHaveAttribute("aria-expanded", "true");

  const dialog = screen.getByRole("dialog", { name: "CAIPE Helper" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Expand helper" }));
  fireEvent.click(dialog);
  expect(dialog).toHaveAttribute("open");
  fireEvent(dialog, new Event("cancel", { cancelable: true, bubbles: true }));
  expect(launcher).toHaveAttribute("aria-expanded", "false");

  fireEvent.click(launcher);
  fireEvent.click(screen.getByRole("button", { name: "Close helper" }));
  expect(launcher).toHaveAttribute("aria-expanded", "false");
});

it("sends structured context for the visible chat warning without sending the chat transcript or stale issues", async () => {
  const id = "df170117-3888-41e4-a60d-55494a769779";
  const pathname = `/chat/${id}`;
  const privateMessage = "Example private conversation text";
  const when = new Date();
  window.history.replaceState({}, "", pathname);
  useChatStore.setState({ activeConversationId: id, conversations: [{
    id, title: "Example chat", createdAt: when, updatedAt: when, participants: [], streamEvents: [],
    messages: [{
      id: "example-answer", role: "assistant", content: privateMessage, timestamp: when, isFinal: true,
      streamEvents: [createStreamEvent("warning", {
        message: "MCP server 'example-service' is unavailable. Tools from this server will not work.",
      })],
    }],
  }] });
  try {
    const first = fakeStream();
    render(<PlatformHelper pathname={pathname} />);
    fireEvent.click(screen.getByRole("button", { name: "CAIPE Helper" }));
    const dialog = within(screen.getByRole("dialog", { name: "CAIPE Helper" }));
    const composer = dialog.getByRole("textbox", { name: "Ask CAIPE" });
    fireEvent.change(composer, { target: { value: "What does this warning mean?" } });
    fireEvent.click(dialog.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    const body = String(fetchSpy.mock.calls[0][1]?.body);
    expect(JSON.parse(body)).toMatchObject({
      page_id: "/chat/[uuid]",
      chat_issues: [{ code: "mcp_server_unavailable", server_name: "example-service" }],
    });
    expect(body).not.toContain(id);
    expect(body).not.toContain(privateMessage);
    expect(body).not.toContain("will not work");
    await act(async () => { first.finish(); });

    window.history.replaceState({}, "", "/settings/notifications");
    const second = fakeStream();
    fireEvent.change(composer, { target: { value: "What warning do you see now?" } });
    fireEvent.click(dialog.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
    expect(JSON.parse(String(fetchSpy.mock.calls[1][1]?.body))).not.toHaveProperty("chat_issues");
    await act(async () => { second.finish(); });
  } finally {
    useChatStore.setState({ conversations: [] });
  }
});

it.each([
  ["Where is the default model?", "platform-default-model", "Platform LLM"],
  ["Where are schedules?", "schedules", "Schedules"],
  ["Where are MCP servers?", "mcp-servers", "MCP Servers"],
  ["What about setting a RAG collection?", "rag-collections", "Collections"],
])("offers Show me for the registered guidance target in %s", async (question, target, label) => {
  const stream = fakeStream();
  render(<PlatformHelper pathname="/" />);
  fireEvent.click(screen.getByRole("button", { name: "CAIPE Helper" }));
  const dialog = screen.getByRole("dialog", { name: "CAIPE Helper" });
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Ask CAIPE" }),
    { target: { value: question } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
  await act(async () => {
    stream.send("TOOL_CALL_START", { toolCallId: "show", toolCallName: "show_me" });
    stream.send("TOOL_CALL_RESULT", { tool_call_id: "show", content: JSON.stringify({ target_id: target }) });
    stream.send("TOOL_CALL_END", { toolCallId: "show" });
    stream.send("TEXT_MESSAGE_CONTENT", { delta: `Open ${label}.` });
    stream.finish();
  });
  const showMe = await within(dialog).findByRole("button", { name: `Show me ${label}` });
  const regenerate = await within(dialog).findByRole("button", { name: "Regenerate response" });
  await waitFor(() => expect(showMe).toBeVisible());
  expect(showMe.compareDocumentPosition(regenerate) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.queryByTestId("platform-helper-spotlight")).not.toBeInTheDocument();
});

it("stays open and can reopen while Show me tracks a covered target", async () => {
  const stream = fakeStream();
  render(<><a href="/schedules" data-tour="schedules">Schedules</a><PlatformHelper pathname="/" /></>);
  const launcher = screen.getByRole("button", { name: "CAIPE Helper" });
  fireEvent.click(launcher);
  const dialog = screen.getByRole("dialog", { name: "CAIPE Helper" });
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Ask CAIPE" }),
    { target: { value: "Where are schedules?" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Send message" }));
  await act(async () => {
    stream.send("TOOL_CALL_START", { toolCallId: "show", toolCallName: "show_me" });
    stream.send("TOOL_CALL_RESULT", { tool_call_id: "show", content: '{"target_id":"schedules"}' });
    stream.send("TOOL_CALL_END", { toolCallId: "show" });
    stream.send("TEXT_MESSAGE_CONTENT", { delta: "Open Schedules." });
    stream.finish();
  });
  const showMe = await within(dialog).findByRole("button", { name: "Show me Schedules" });
  await waitFor(() => expect(showMe).toBeVisible());
  const bounds = jest.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(50, 50, 100, 38));
  const hitTest = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => dialog });
  jest.useFakeTimers();
  try {
    fireEvent.click(showMe);
    act(() => jest.advanceTimersByTime(120));
    expect(dialog).toHaveAttribute("open");
    fireEvent.click(within(dialog).getByRole("button", { name: "Close helper" }));
    expect(dialog).not.toHaveAttribute("open");
    fireEvent.click(launcher);
    act(() => jest.advanceTimersByTime(120));
    expect(dialog).toHaveAttribute("open");
    expect(within(dialog).getByRole("button", { name: "Show me Schedules" })).toBeVisible();
  } finally {
    jest.useRealTimers();
    bounds.mockRestore();
    if (hitTest) Object.defineProperty(document, "elementFromPoint", hitTest);
    else Reflect.deleteProperty(document, "elementFromPoint");
  }
});

it("stops a helper response by aborting its private connection", async () => {
  const stream = fakeStream();
  render(<PlatformHelper pathname="/" />);
  fireEvent.click(screen.getByRole("button", { name: "CAIPE Helper" }));
  const composer = screen.getByRole("textbox", { name: "Ask CAIPE" });
  fireEvent.change(composer, { target: { value: "Show available resources." } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));

  const signal = fetchSpy.mock.calls[0][1]?.signal;
  expect(signal?.aborted).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Stop generating" }));
  expect(signal?.aborted).toBe(true);
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "Send message" })).toBeInTheDocument();
  await act(async () => { stream.finish(); });
});

const savedId = "aa112233-4455-4677-8899-aabbccddeeff";
const savedAt = "2026-01-02T00:00:00.000Z";
const savedChat = { _id: savedId, title: "Review an earlier change", created_at: savedAt, updated_at: savedAt };
const savedTranscript = {
  ...savedChat,
  messages: [
    {
      message_id: "turn-example-user", conversation_id: savedId,
      role: "user", content: "Review an earlier change", created_at: savedAt, metadata: { turn_id: "turn-example" },
    },
    {
      message_id: "turn-example-assistant", conversation_id: savedId,
      role: "assistant", content: "Your earlier proposal is ready.", created_at: savedAt,
      metadata: { turn_id: "turn-example", is_final: true },
    },
  ],
};

function fakeJson(payload: unknown) {
  return { ok: true, json: async () => payload } as Response;
}

it("continues an applied review after restoring the paused Helper transcript", async () => {
  const [user, assistant] = savedTranscript.messages;
  sessionStorage.setItem("caipe:platform-helper", JSON.stringify({
    subject: "test-user", open: true, conversationId: savedId,
  }));
  const resumed = fakeStream(false);
  fetchSpy.mockImplementation(async request => {
    if (request === `/api/platform/helper/history/${savedId}`) return fakeJson({
      ...savedTranscript,
      messages: [user, {
        ...assistant,
        metadata: { ...assistant.metadata, is_final: false, turn_status: "waiting_for_input" },
        stream_events: [
          createStreamEvent("content", { text: assistant.content, namespace: [] }),
          platformChangeReviewEvent("example-review", { change_id: changeId }),
        ],
      }],
    });
    if (request === changeEndpoint) return fakeJson({ data: { ...proposal, status: "applied" } });
    if (request === "/api/platform/helper") return resumed.response;
    return fakeJson({ title: "Example chat" });
  });
  render(<PlatformHelper pathname="/" subject="test-user" />);
  const dialog = within(await screen.findByRole("dialog", { name: "CAIPE Helper" }));
  await dialog.findByRole("button", { name: "Continue conversation" });
  fireEvent.click(dialog.getByRole("button", { name: "Close helper" }));
  fireEvent.click(screen.getByRole("button", { name: "CAIPE Helper" }));
  fireEvent.click(await dialog.findByRole("button", { name: "Continue conversation" }));

  const request = fetchSpy.mock.calls.find(([url]) => url === "/api/platform/helper");
  expect(JSON.parse(String(request?.[1]?.body))).toMatchObject({
    conversation_id: savedId, turn_id: "turn-example", resume_change_id: changeId,
  });
  await act(async () => {
    resumed.send("TEXT_MESSAGE_CONTENT", { delta: "The saved turn continued." });
    resumed.finish();
  });
  expect(await dialog.findByText(/The saved turn continued\./)).toBeVisible();
  expect(fetchSpy.mock.calls.some(([url]) => String(url).endsWith("/apply"))).toBe(false);
});

it("moves a Helper chat into the shared Archive and restores that entry independently of a regular chat", async () => {
  let archived = false;
  let restored = false;
  const helperResponse = (data: unknown) => ({
    ok: true, text: async () => JSON.stringify({ success: true, data }),
  } as Response);
  fetchSpy.mockImplementation(async (request, init) => {
    switch (String(request)) {
      case "/api/platform/helper/history?page=1":
        return fakeJson({ items: archived ? [] : [savedChat], has_more: false });
      case `/api/chat/conversations/${savedId}?kind=platform-helper`:
        archived = init?.method === "DELETE";
        return helperResponse({ deleted: archived, permanent: false });
      case "/api/chat/conversations/trash?page_size=100":
        return helperResponse({ items: [
          { _id: savedId, title: savedChat.title, kind: "platform-helper", deleted_at: new Date().toISOString() },
          { _id: savedId, title: "Regular chat", deleted_at: new Date().toISOString() },
        ] });
      case `/api/chat/conversations/${savedId}/restore?kind=platform-helper`:
        restored = init?.method === "POST";
        archived = !restored;
        return helperResponse(savedChat);
      default:
        throw new Error("Unexpected History test request");
    }
  });
  render(<PlatformHelper pathname="/" />);
  fireEvent.click(screen.getByRole("button", { name: "CAIPE Helper" }));
  const helper = screen.getByRole("dialog", { name: "CAIPE Helper" });
  fireEvent.click(within(helper).getByRole("button", { name: "Expand helper" }));
  fireEvent.mouseDown(within(helper).getByRole("tab", { name: "History" }));
  fireEvent.click(await within(helper).findByRole("button", { name: "Archive conversation" }));
  await waitFor(() => expect(within(helper).queryByRole("button", { name: savedChat.title })).not.toBeInTheDocument());
  expect(archived).toBe(true);

  fireEvent.click(within(helper).getByRole("button", { name: "Open chat archive" }));
  const archive = await within(helper).findByRole("dialog", { name: "Archive" });
  const [restoreHelper] = await within(archive).findAllByRole("button", { name: "Restore conversation" });
  fireEvent.click(restoreHelper);
  await waitFor(() => expect(within(archive).queryByText(savedChat.title)).not.toBeInTheDocument());
  expect(restored).toBe(true);
  expect(within(archive).getByText("Regular chat")).toBeInTheDocument();
  fireEvent.click(within(archive).getByRole("button", { name: "Close" }));
  expect(await within(helper).findByRole("button", { name: savedChat.title })).toBeInTheDocument();
});

it("uses the configured application name in the helper's accessible controls", () => {
  const runtime = window as Window & { __APP_CONFIG__?: Record<string, unknown> };
  const originalConfig = runtime.__APP_CONFIG__;
  runtime.__APP_CONFIG__ = { ...originalConfig, appName: "Example Workspace" };
  try {
    render(<PlatformHelper pathname="/" />);
    const launcher = screen.getByRole("button", { name: "Example Workspace Helper" });
    expect(launcher).toHaveTextContent("");
    fireEvent.click(launcher);
    const dialog = screen.getByRole("dialog", { name: "Example Workspace Helper" });
    expect(within(dialog).getByRole("textbox", { name: "Ask Example Workspace" })).toBeInTheDocument();
    const connect = within(dialog).getByRole("link", { name: /Connect a client .* manage Example Workspace/ });
    fireEvent.focus(connect);
    expect(within(dialog).getByRole("tooltip")).toHaveTextContent("manage Example Workspace");
  } finally {
    runtime.__APP_CONFIG__ = originalConfig;
  }
});

it("opens a private history thread, continues it, and starts a separate helper chat", async () => {
  useChatStore.setState({ activeConversationId: "main-chat", pendingMessage: "Main chat draft" });
  const [user, assistant] = savedTranscript.messages;
  const proposalTranscript = {
    ...savedTranscript,
    messages: [user, {
      ...assistant,
      stream_events: [
        createStreamEvent("tool_start", { tool_call_id: "tool-example", tool_name: "propose_platform_change", namespace: [] }),
        createStreamEvent("tool_end", { tool_call_id: "tool-example", result: JSON.stringify({ change_id: changeId }), namespace: [] }),
        createStreamEvent("content", { text: assistant.content, namespace: [] }),
      ],
    }],
  };
  fetchSpy
    .mockResolvedValueOnce(fakeJson({ items: [savedChat], has_more: false }))
    .mockResolvedValueOnce(fakeJson(proposalTranscript))
    .mockImplementation(async (request) => {
      if (request === changeEndpoint) return fakeJson({ data: proposal });
      throw new Error("Unexpected Helper request");
    });

  render(<PlatformHelper pathname="/" />);
  fireEvent.click(screen.getByRole("button", { name: "CAIPE Helper" }));
  const dialog = within(screen.getByRole("dialog", { name: "CAIPE Helper" }));
  expect(dialog.queryByRole("tab", { name: "History" })).not.toBeInTheDocument();

  const composer = dialog.getByRole("textbox", { name: "Ask CAIPE" });
  fireEvent.change(composer, { target: { value: "Unsent draft" } });
  fireEvent.click(dialog.getByRole("button", { name: "Expand helper" }));
  fireEvent.mouseDown(dialog.getByRole("tab", { name: "History" }));
  const row = await dialog.findByRole("button", { name: savedChat.title });
  expect(dialog.queryByRole("textbox", { name: "Ask CAIPE" })).not.toBeInTheDocument();
  expect(fetchSpy.mock.calls[0][0]).toBe("/api/platform/helper/history?page=1");
  fireEvent.click(row);

  await waitFor(() => {
    expect(dialog.getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "true");
    expect(dialog.getByText("Your earlier proposal is ready.")).toBeVisible();
  });
  expect(dialog.getByRole("tab", { name: "Chat" })).toHaveFocus();
  expect(fetchSpy.mock.calls[1][0]).toBe("/api/platform/helper/history/" + savedId);
  expect(await dialog.findByRole("button", { name: "Discard proposal" })).toBeEnabled();
  expect(fetchSpy).toHaveBeenCalledWith(changeEndpoint, expect.objectContaining({ cache: "no-store" }));

  fireEvent.click(dialog.getByRole("button", { name: "Collapse helper" }));
  expect(dialog.getByText("Your earlier proposal is ready.")).toBeInTheDocument();
  const stream = fakeStream();
  const restoredComposer = dialog.getByRole("textbox", { name: "Ask CAIPE" });
  expect(restoredComposer).toHaveValue("");
  fireEvent.change(restoredComposer, { target: { value: "What happens next?" } });
  fireEvent.keyDown(restoredComposer, { key: "Enter" });
  await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith("/api/platform/helper", expect.anything()));
  const request = fetchSpy.mock.calls.find(([url]) => url === "/api/platform/helper");
  expect(JSON.parse(String(request?.[1]?.body))).toMatchObject({
    conversation_id: savedId, message: "What happens next?",
  });
  await act(async () => { stream.finish(); });

  fireEvent.click(dialog.getByRole("button", { name: "Expand helper" }));
  fireEvent.click(dialog.getByRole("button", { name: "New chat" }));
  expect(dialog.getByRole("heading", { name: "Let's get agent-ing" })).toBeInTheDocument();
  expect(dialog.queryByText("Your earlier proposal is ready.")).not.toBeInTheDocument();
  expect(useChatStore.getState()).toMatchObject({
    activeConversationId: "main-chat", pendingMessage: "Main chat draft", conversations: [],
  });
});

it("keeps the current draft when history is collapsed during a transcript request", async () => {
  let finishRequest: (response: Response) => void = () => {};
  fetchSpy
    .mockResolvedValueOnce(fakeJson({ items: [savedChat], has_more: false }))
    .mockImplementationOnce(() => new Promise(resolve => { finishRequest = resolve; }));

  render(<PlatformHelper pathname="/" />);
  fireEvent.click(screen.getByRole("button", { name: "CAIPE Helper" }));
  const dialog = within(screen.getByRole("dialog", { name: "CAIPE Helper" }));
  const composer = dialog.getByRole("textbox", { name: "Ask CAIPE" });
  fireEvent.change(composer, { target: { value: "Keep this draft" } });
  fireEvent.click(dialog.getByRole("button", { name: "Expand helper" }));
  fireEvent.mouseDown(dialog.getByRole("tab", { name: "History" }));
  fireEvent.click(await dialog.findByRole("button", { name: savedChat.title }));
  const signal = fetchSpy.mock.calls[1][1]?.signal;
  expect(signal?.aborted).toBe(false);

  fireEvent.click(dialog.getByRole("button", { name: "Collapse helper" }));
  expect(signal?.aborted).toBe(true);
  await act(async () => { finishRequest(fakeJson(savedTranscript)); });

  expect(dialog.getByRole("textbox", { name: "Ask CAIPE" })).toBe(composer);
  expect(composer).toHaveValue("Keep this draft");
  expect(dialog.queryByText("Your earlier proposal is ready.")).not.toBeInTheDocument();
});

function openHelperHistory() {
  render(<PlatformHelper pathname="/" />);
  fireEvent.click(screen.getByRole("button", { name: "CAIPE Helper" }));
  const dialog = within(screen.getByRole("dialog", { name: "CAIPE Helper" }));
  fireEvent.click(dialog.getByRole("button", { name: "Expand helper" }));
  fireEvent.mouseDown(dialog.getByRole("tab", { name: "History" }));
  return dialog;
}

it.each(["generated title", "completed fallback", "request failure"])(
  "refreshes an open history row and stops after a %s",
  async (outcome) => {
    jest.useFakeTimers();
    try {
      const title = outcome === "generated title" ? "Earlier Change Review" : savedChat.title;
      fetchSpy.mockResolvedValueOnce(fakeJson({ items: [{ ...savedChat, title_pending: true }], has_more: false }));
      if (outcome === "request failure") fetchSpy.mockRejectedValueOnce(new Error("Unavailable"));
      else fetchSpy.mockResolvedValueOnce(fakeJson({ items: [{ ...savedChat, title }], has_more: false }));
      const dialog = openHelperHistory();
      const row = await dialog.findByRole("button", { name: savedChat.title });
      await act(async () => { await jest.advanceTimersByTimeAsync(500); });
      expect(dialog.getByRole("button", { name: title })).toBe(row);
      await act(async () => { await jest.advanceTimersByTimeAsync(30_000); });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  },
);

it("bounds pending title refreshes even when the server keeps reporting pending", async () => {
  jest.useFakeTimers();
  try {
    fetchSpy.mockResolvedValue(fakeJson({ items: [{ ...savedChat, title_pending: true }], has_more: false }));
    const dialog = openHelperHistory();
    await dialog.findByRole("button", { name: savedChat.title });
    await act(async () => { await jest.advanceTimersByTimeAsync(60_000); });
    expect(fetchSpy).toHaveBeenCalledTimes(8);
  } finally {
    jest.useRealTimers();
  }
});

it("aborts an in-flight title refresh when history closes", async () => {
  jest.useFakeTimers();
  try {
    fetchSpy
      .mockResolvedValueOnce(fakeJson({ items: [{ ...savedChat, title_pending: true }], has_more: false }))
      .mockImplementationOnce(() => new Promise(() => {}));
    const dialog = openHelperHistory();
    await dialog.findByRole("button", { name: savedChat.title });
    await act(async () => { await jest.advanceTimersByTimeAsync(500); });
    const signal = fetchSpy.mock.calls[1][1]?.signal;
    expect(signal?.aborted).toBe(false);
    fireEvent.click(dialog.getByRole("button", { name: "Collapse helper" }));
    expect(signal?.aborted).toBe(true);
    await act(async () => { await jest.advanceTimersByTimeAsync(30_000); });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  } finally {
    jest.useRealTimers();
  }
});

it("stages a chosen screenshot with the shared picker and sends its bytes only on submit", async () => {
  const encoded = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX2YAAAAASUVORK5CYII=";
  const image = new File([Uint8Array.from(atob(encoded), char => char.charCodeAt(0))], "example.png", { type: "image/png" });
  const stream = fakeStream();
  render(<PlatformHelper pathname="/" />);
  fireEvent.click(screen.getByRole("button", { name: /Helper$/ }));
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByRole("button", { name: "Attach images" })).toBeInTheDocument();
  const picker = dialog.querySelector<HTMLInputElement>('input[type="file"]')!;
  expect(picker.accept).toBe("image/png,image/jpeg,image/gif,image/webp");
  fireEvent.change(picker, { target: { files: [image] } });
  expect(within(dialog).getByRole("button", { name: "Remove example.png" })).toBeInTheDocument();
  expect(fetchSpy).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
  expect(fetchSpy.mock.calls[0][0]).toBe("/api/platform/helper");
  expect(JSON.parse(String(fetchSpy.mock.calls[0][1]?.body))).toMatchObject({
    message: "", files: [{ mime_type: "image/png", name: "example.png", data: encoded }],
  });
  await act(async () => { stream.finish(); });
});

it.each([false, true])("keeps the helper open when its attachment picker is canceled (expanded: %s)", (expanded) => {
  render(<PlatformHelper pathname="/" />);
  const launcher = screen.getByRole("button", { name: "CAIPE Helper" });
  fireEvent.click(launcher);
  const dialog = screen.getByRole("dialog", { name: "CAIPE Helper" });
  if (expanded) fireEvent.click(within(dialog).getByRole("button", { name: "Expand helper" }));
  const composer = within(dialog).getByRole("textbox", { name: "Ask CAIPE" });
  fireEvent.change(composer, { target: { value: "Keep this draft" } });
  const picker = dialog.querySelector<HTMLInputElement>('input[type="file"]')!;
  fireEvent.click(within(dialog).getByRole("button", { name: "Attach images" }));
  fireEvent(picker, new Event("cancel", { bubbles: true }));

  expect(dialog).toHaveAttribute("open");
  expect(launcher).toHaveAttribute("aria-expanded", "true");
  expect(within(dialog).getByRole("textbox", { name: "Ask CAIPE" })).toHaveValue("Keep this draft");
  expect(fetchSpy).not.toHaveBeenCalled();

  if (expanded) fireEvent(dialog, new Event("cancel", { cancelable: true }));
  else fireEvent.keyDown(composer, { key: "Escape" });
  expect(dialog).not.toHaveAttribute("open");
  expect(launcher).toHaveFocus();
});

it("starts a new chat from compact mode while keeping the previous thread in History", async () => {
  const history = { items: [savedChat], has_more: false };
  fetchSpy
    .mockResolvedValueOnce(fakeJson(history))
    .mockResolvedValueOnce(fakeJson(savedTranscript))
    .mockResolvedValueOnce(fakeJson(history));
  render(<PlatformHelper pathname="/" />);
  fireEvent.click(screen.getByRole("button", { name: "CAIPE Helper" }));
  const dialog = screen.getByRole("dialog", { name: "CAIPE Helper" });
  const inDialog = within(dialog);
  expect(inDialog.getAllByRole("button", { name: "New chat" })).toHaveLength(1);
  fireEvent.click(inDialog.getByRole("button", { name: "Expand helper" }));
  expect(inDialog.getAllByRole("button", { name: "New chat" })).toHaveLength(1);
  fireEvent.mouseDown(inDialog.getByRole("tab", { name: "History" }));
  fireEvent.click(await inDialog.findByRole("button", { name: savedChat.title }));
  await waitFor(() => expect(inDialog.getByText("Your earlier proposal is ready.")).toBeVisible());
  fireEvent.click(inDialog.getByRole("button", { name: "Collapse helper" }));
  fireEvent.change(inDialog.getByRole("textbox", { name: "Ask CAIPE" }), { target: { value: "Prior draft" } });
  const quickNewChat = within(inDialog.getByRole("navigation", { name: "Helper controls" }))
    .getByRole("button", { name: "New chat" });
  fireEvent.click(quickNewChat);

  expect(inDialog.getByRole("heading", { name: "Let's get agent-ing" })).toBeVisible();
  expect(inDialog.getByRole("textbox", { name: "Ask CAIPE" })).toHaveValue("");
  expect(inDialog.queryByText("Your earlier proposal is ready.")).not.toBeInTheDocument();
  fireEvent.click(inDialog.getByRole("button", { name: "Expand helper" }));
  fireEvent.mouseDown(inDialog.getByRole("tab", { name: "History" }));
  const priorThread = await inDialog.findByRole("button", { name: savedChat.title });
  expect(priorThread).not.toHaveAttribute("aria-current");
});

const helperTabKey = "caipe:platform-helper";
const tabSubject = "test-user";

it("restores the expanded Helper and a newly saved conversation on refresh", async () => {
  const stream = fakeStream();
  const first = render(<PlatformHelper pathname="/" subject={tabSubject} />);
  fireEvent.click(screen.getByRole("button", { name: "CAIPE Helper" }));
  const panel = within(screen.getByRole("dialog", { name: "CAIPE Helper" }));
  fireEvent.click(panel.getByRole("button", { name: "Expand helper" }));
  fireEvent.change(panel.getByRole("textbox", { name: "Ask CAIPE" }), { target: { value: "Private first turn" } });
  fireEvent.click(panel.getByRole("button", { name: "Send message" }));

  await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
  const { conversation_id: id } = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body));
  await waitFor(() => expect(JSON.parse(sessionStorage.getItem(helperTabKey)!)).toEqual({
    subject: tabSubject, open: true, expanded: true, conversationId: id,
  }));
  await act(async () => { stream.finish(); });
  fireEvent.change(panel.getByRole("textbox", { name: "Ask CAIPE" }), { target: { value: "Private unsent draft" } });
  first.unmount();

  fetchSpy.mockResolvedValueOnce(fakeJson({ ...savedTranscript, _id: id }));
  render(<PlatformHelper pathname="/" subject={tabSubject} />);
  const restored = await screen.findByRole("dialog", { name: "CAIPE Helper" });
  expect(restored).toHaveAttribute("aria-modal", "true");
  expect(within(restored).getByRole("heading", { name: /^CAIPE Helper/ })).toHaveFocus();
  await waitFor(() => expect(within(restored).getByText("Your earlier proposal is ready.")).toBeVisible());
  expect(within(restored).getByRole("textbox", { name: "Ask CAIPE" })).toHaveValue("");
  expect(fetchSpy).toHaveBeenNthCalledWith(2, `/api/platform/helper/history/${id}`, {
    cache: "no-store", signal: expect.any(AbortSignal),
  });
  expect(sessionStorage.getItem(helperTabKey)).not.toMatch(/Private|proposal/);
});

it("keeps the Helper closed on refresh and loads the selected conversation when reopened", async () => {
  fetchSpy
    .mockResolvedValueOnce(fakeJson({ items: [savedChat], has_more: false }))
    .mockResolvedValueOnce(fakeJson(savedTranscript));
  const first = render(<PlatformHelper pathname="/" subject={tabSubject} />);
  fireEvent.click(screen.getByRole("button", { name: "CAIPE Helper" }));
  const panel = within(screen.getByRole("dialog", { name: "CAIPE Helper" }));
  fireEvent.click(panel.getByRole("button", { name: "Expand helper" }));
  fireEvent.mouseDown(panel.getByRole("tab", { name: "History" }));
  fireEvent.click(await panel.findByRole("button", { name: savedChat.title }));
  await waitFor(() => expect(panel.getByText("Your earlier proposal is ready.")).toBeVisible());
  fireEvent.click(panel.getByRole("button", { name: "Close helper" }));
  first.unmount();

  fetchSpy.mockResolvedValueOnce(fakeJson(savedTranscript));
  render(<PlatformHelper pathname="/" subject={tabSubject} />);
  const launcher = screen.getByRole("button", { name: "CAIPE Helper" });
  expect(launcher).toHaveAttribute("aria-expanded", "false");
  expect(fetchSpy).toHaveBeenCalledTimes(2);
  fireEvent.click(launcher);
  await waitFor(() => expect(screen.getByText("Your earlier proposal is ready.")).toBeVisible());
  expect(fetchSpy).toHaveBeenNthCalledWith(3, `/api/platform/helper/history/${savedId}`, expect.anything());

  fireEvent.click(screen.getByRole("button", { name: "New chat" }));
  expect(JSON.parse(sessionStorage.getItem(helperTabKey)!)).toEqual({ subject: tabSubject, open: true, expanded: false });
});

it("aborts transcript restoration when the signed-in account switches", async () => {
  sessionStorage.setItem(helperTabKey, JSON.stringify({ subject: tabSubject, open: true, conversationId: savedId }));
  let finishRequest: (response: Response) => void = () => {};
  fetchSpy.mockImplementationOnce(() => new Promise(resolve => { finishRequest = resolve; }));
  const { rerender } = render(<PlatformHelper pathname="/" subject={tabSubject} />);
  const panel = screen.getByRole("dialog");
  const loading = await within(panel).findByRole("status");
  expect(loading).toHaveTextContent("Loading your Helper chat");
  expect(loading).toHaveClass("sr-only");
  const spinner = within(panel).getByAltText("CAIPE");
  expect(spinner.closest('[aria-hidden="true"]')).toBeInTheDocument();
  expect(spinner).toBeVisible();
  const signal = fetchSpy.mock.calls[0][1]?.signal;

  rerender(<PlatformHelper pathname="/" subject="other-user" />);
  expect(signal?.aborted).toBe(true);
  expect(screen.getByRole("button", { name: "CAIPE Helper" })).toHaveAttribute("aria-expanded", "false");
  await act(async () => { finishRequest(fakeJson(savedTranscript)); });
  fireEvent.click(screen.getByRole("button", { name: "CAIPE Helper" }));
  expect(screen.getByRole("textbox", { name: "Ask CAIPE" })).toHaveValue("");
  expect(screen.queryByText("Your earlier proposal is ready.")).not.toBeInTheDocument();
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  expect(JSON.parse(sessionStorage.getItem(helperTabKey)!)).toEqual({ subject: "other-user", open: true, expanded: false });
});

it("leaves the Helper closed when returning from a route with its own assistant", async () => {
  sessionStorage.setItem(helperTabKey, JSON.stringify({ subject: tabSubject, open: true, conversationId: savedId }));
  fetchSpy.mockResolvedValueOnce(fakeJson(savedTranscript));
  const { rerender } = render(<PlatformHelper pathname="/" subject={tabSubject} />);
  await waitFor(() => expect(screen.getByText("Your earlier proposal is ready.")).toBeVisible());

  rerender(<PlatformHelper pathname="/apps/example" subject={tabSubject} />);
  expect(screen.queryByRole("button", { name: "CAIPE Helper" })).not.toBeInTheDocument();
  rerender(<PlatformHelper pathname="/settings" subject={tabSubject} />);
  expect(screen.getByRole("button", { name: "CAIPE Helper" })).toHaveAttribute("aria-expanded", "false");
  expect(fetchSpy).toHaveBeenCalledTimes(1);
});

it("clears an unavailable transcript reference and keeps the Helper usable", async () => {
  sessionStorage.setItem(helperTabKey, JSON.stringify({ subject: tabSubject, open: true, conversationId: savedId }));
  fetchSpy.mockResolvedValueOnce({ ok: false, status: 404 } as Response);
  render(<PlatformHelper pathname="/" subject={tabSubject} />);

  const panel = within(await screen.findByRole("dialog", { name: "CAIPE Helper" }));
  expect(await panel.findByRole("textbox", { name: "Ask CAIPE" })).toHaveValue("");
  expect(panel.getByRole("status")).toHaveTextContent("Couldn’t reopen your last Helper chat");
  expect(JSON.parse(sessionStorage.getItem(helperTabKey)!)).toEqual({ subject: tabSubject, open: true, expanded: false });
});
