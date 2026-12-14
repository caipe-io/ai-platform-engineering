import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ChatCoordination } from "@/hooks/use-chat-coordination";
import { DynamicAgentContext } from "../DynamicAgentContext";
import type { DynamicAgentConfig } from "@/types/dynamic-agent";
import type { Conversation } from "@/types/a2a";
import { createStreamEvent } from "@/lib/streaming/types";

const mockConversation: Conversation = { id: "example-chat", title: "Example", participants: [], createdAt: new Date(), updatedAt: new Date(), messages: [], streamEvents: [createStreamEvent("tool_start", { tool_name: "write_todos", tool_call_id: "todo", namespace: [], args: { todos: [{ content: "Check the result", status: "pending" }] } })] };
jest.mock("@/store/chat-store", () => ({ useChatStore: (selector: (s: unknown) => unknown) => selector({ clearStreamEvents: jest.fn(), conversations: [mockConversation], contextUsageByConversation: {}, streamingConversations: new Map(), externalActivity: {} }) }));
jest.mock("@/store/feature-flag-store", () => ({ useFeatureFlagStore: (selector: (s: unknown) => unknown) => selector({ flags: {} }) }));
jest.mock("next-auth/react", () => ({ useSession: () => ({ data: { user: { email: "viewer@example.com" } } }) }));
jest.mock("@/components/dynamic-agents/AgentAvatar", () => ({ AgentAvatar: () => null }));
jest.mock("@/components/chat/AgentHarnessBadge", () => ({ AgentHarnessBadge: () => <span>Runtime</span> }));
jest.mock("@/components/chat/ContextUsageIndicator", () => ({ ContextUsageDetails: () => null }));
jest.mock("../FileTree", () => ({ FileTree: ({ files }: { files: string[] }) => <div>{files.join(",")}</div> }));

const agent = { _id: "example-agent", name: "Example agent", model: { id: "example-model" }, subagents: [{ agent_id: "helper", name: "Helper", description: "Checks work" }] } as DynamicAgentConfig;

beforeEach(() => { global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ files: ["report.md"] }) }); });

it("shows actual configured agents and saved tasks, with no pretend coordination toggle", () => {
  render(<DynamicAgentContext conversationId="example-chat" agentId="example-agent" agent={agent} readOnly />);
  expect(screen.getAllByRole("tab")[0]).toHaveAccessibleName("Agent Teams");
  expect(screen.getByRole("tab", { name: "Agent Teams" })).toHaveAttribute("aria-selected", "true");
  const agents = within(screen.getByRole("region", { name: "Agents" }));
  expect(agents.getByText("Example agent")).toBeInTheDocument();
  expect(agents.getByText("Helper")).toBeInTheDocument();
  expect(screen.getByText("Check the result")).toBeInTheDocument();
  expect(screen.queryByRole("combobox", { name: "Chat mode" })).not.toBeInTheDocument();
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Agent info" }), { button: 0, ctrlKey: false });
  expect(screen.queryByRole("button", { name: "Refresh Agent Session" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Download Chat" })).toBeInTheDocument();
});

it("loads files on demand, distinguishes errors from empty results, and retries", async () => {
  (fetch as jest.Mock).mockResolvedValueOnce({ ok: false, status: 403 });
  const warning = jest.spyOn(console, "warn").mockImplementation(() => {});
  render(<DynamicAgentContext conversationId="example-chat" agentId="example-agent" agent={agent} />);
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Agent Teams" }), { button: 0, ctrlKey: false });
  fireEvent.click(screen.getByRole("button", { name: "Workspace files" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("could not be loaded");
  fireEvent.click(screen.getByRole("button", { name: "Refresh files" }));
  expect(await screen.findByText("report.md")).toBeInTheDocument();
  expect(fetch).toHaveBeenCalledWith(expect.stringContaining(encodeURIComponent('["example-agent","example-chat","filesystem"]')), expect.objectContaining({ signal: expect.any(AbortSignal) }));
  warning.mockRestore();
});

it("opens a requested workspace section from the collapsed rail", async () => {
  const onCollapse = jest.fn();
  const { rerender } = render(<DynamicAgentContext conversationId="example-chat" agentId="example-agent" agent={agent} collapsed onCollapse={onCollapse} />);
  fireEvent.click(screen.getByRole("button", { name: "Open workspace files" }));
  expect(onCollapse).toHaveBeenCalledWith(false);
  expect(fetch).not.toHaveBeenCalled();
  rerender(<DynamicAgentContext conversationId="example-chat" agentId="example-agent" agent={agent} collapsed={false} onCollapse={onCollapse} />);
  await waitFor(() => expect(screen.getByText("report.md")).toBeInTheDocument());
});

it("does not mark an unfinished delegation complete just because no browser is streaming", () => {
  const previous = mockConversation.streamEvents;
  mockConversation.streamEvents = [createStreamEvent("tool_start", { tool_name: "task", tool_call_id: "child-run", namespace: [], args: { subagent_type: "Example helper", description: "Review the change" } })];
  render(<DynamicAgentContext conversationId="example-chat" agentId="example-agent" agent={agent} />);
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Agent Teams" }), { button: 0, ctrlKey: false });
  expect(screen.getByText("Completion unconfirmed")).toBeInTheDocument();
  mockConversation.streamEvents = previous;
});

it("does not infer child completion from a done parent turn", () => {
  const previous = mockConversation.streamEvents;
  mockConversation.streamEvents = [createStreamEvent("tool_start", { tool_name: "task", tool_call_id: "unfinished-child", namespace: [], args: { subagent_type: "Example helper", description: "Review the change" } })];
  mockConversation.messages = [{ id: "parent", role: "assistant", content: "Done", timestamp: new Date(), turnStatus: "done", streamEvents: mockConversation.streamEvents }];
  render(<DynamicAgentContext conversationId="example-chat" agentId="example-agent" agent={agent} />);
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Agent Teams" }), { button: 0, ctrlKey: false });
  expect(screen.getByText("Completion unconfirmed")).toBeInTheDocument();
  mockConversation.streamEvents = previous;
  mockConversation.messages = [];
});

describe("Team Room tab", () => {
  const room = <section aria-label="Example room">Room feed</section>;

  it("is only offered when the chat view provides a room", () => {
    render(<DynamicAgentContext conversationId="example-chat" agentId="example-agent" agent={agent} />);
    expect(screen.queryByRole("tab", { name: "Team Room" })).not.toBeInTheDocument();
  });

  it("shows the room as the selected Workspace tab while it is open", () => {
    render(<DynamicAgentContext conversationId="example-chat" agentId="example-agent" agent={agent} teamRoom={room} teamRoomOpen />);
    expect(screen.getAllByRole("tab").map(tab => tab.textContent)).toEqual(["Agent Teams", "Team Room", "Agent info"]);
    expect(screen.getByRole("tab", { name: "Team Room" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tabpanel", { name: "Team Room" })).toContainElement(screen.getByRole("region", { name: "Example room" }));
    expect(screen.queryByRole("region", { name: "Agents" })).not.toBeInTheDocument();
  });

  it("opens the room from its tab and closes it when another tab is chosen", () => {
    const onTeamRoomOpenChange = jest.fn();
    const { rerender } = render(<DynamicAgentContext conversationId="example-chat" agentId="example-agent" agent={agent} teamRoom={room} onTeamRoomOpenChange={onTeamRoomOpenChange} />);
    expect(screen.getByRole("tab", { name: "Agent Teams" })).toHaveAttribute("aria-selected", "true");
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Team Room" }), { button: 0, ctrlKey: false });
    expect(onTeamRoomOpenChange).toHaveBeenLastCalledWith(true);

    rerender(<DynamicAgentContext conversationId="example-chat" agentId="example-agent" agent={agent} teamRoom={room} teamRoomOpen onTeamRoomOpenChange={onTeamRoomOpenChange} />);
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Agent info" }), { button: 0, ctrlKey: false });
    expect(onTeamRoomOpenChange).toHaveBeenLastCalledWith(false);
    rerender(<DynamicAgentContext conversationId="example-chat" agentId="example-agent" agent={agent} teamRoom={room} onTeamRoomOpenChange={onTeamRoomOpenChange} />);
    expect(screen.getByRole("tab", { name: "Agent info" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("button", { name: "Download Chat" })).toBeInTheDocument();
  });

  it("opens the room from the collapsed rail", () => {
    const onCollapse = jest.fn();
    const onTeamRoomOpenChange = jest.fn();
    render(<DynamicAgentContext conversationId="example-chat" agentId="example-agent" agent={agent} collapsed onCollapse={onCollapse} teamRoom={room} onTeamRoomOpenChange={onTeamRoomOpenChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Open team room" }));
    expect(onTeamRoomOpenChange).toHaveBeenCalledWith(true);
    expect(onCollapse).toHaveBeenCalledWith(false);
  });
});

describe("teammate runtimes", () => {
  const member = (agentId: string, handle: string) => ({ agent_id: agentId, handle, name: handle, added_at: "2026-01-01T00:00:00Z", added_by: "test-user" });
  const coordination = (sandboxAvailable: boolean): ChatCoordination => ({
    agents: [member("example-actor", "summarizer"), member("example-sandbox", "reviewer")],
    availableAgents: [{ ...agent, _id: "example-actor" }, ...(sandboxAvailable ? [{ ...agent, _id: "example-sandbox" }] : [])],
    runtimes: { "example-actor": "actor", "example-sandbox": "claude-code" },
    sandboxAvailable, canManage: false, available: true, loading: false, error: null,
    selectedAgentId: "example-agent", primaryAgentId: "example-agent",
    selectAgent: jest.fn(), refresh: jest.fn(), addAgent: jest.fn(),
  });

  const line = (text: string) => (_: string, element: Element | null) => element?.tagName === "P" && element.textContent === text;

  it("labels each teammate's runtime and says when sandboxes are switched off", () => {
    const { rerender } = render(<DynamicAgentContext conversationId="example-chat" agentId="example-agent" agent={agent} coordination={coordination(false)} />);
    const agents = within(screen.getByRole("region", { name: "Agents" }));
    expect(agents.getByText(line("@summarizer · Joined agent · Actor runtime"))).toBeInTheDocument();
    expect(agents.getByText(line("@reviewer · Turned off by administrator · Claude Code sandbox"))).toBeInTheDocument();
    rerender(<DynamicAgentContext conversationId="example-chat" agentId="example-agent" agent={agent} coordination={coordination(true)} />);
    expect(agents.getByText(line("@reviewer · Joined agent · Claude Code sandbox"))).toBeInTheDocument();
    expect(agents.queryByText(/Turned off/)).not.toBeInTheDocument();
  });
});
