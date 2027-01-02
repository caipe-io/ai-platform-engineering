import React from "react";
import { render, screen, fireEvent, waitFor, act, within } from "@testing-library/react";

// assisted-by Codex Codex-sonnet-4-6

const mockPush = jest.fn();
const mockCreateConversation = jest.fn();
let mockOnRegistryChange: (() => void) | undefined;

jest.mock("next-auth/react", () => ({ useSession: () => ({ data: { sub: "test-user" } }) }));
jest.mock("../RemoteAgentRegistry", () => ({
  RemoteAgentRegistry: ({ renderCatalog, onRegistryChange, onCreateAgent }: { renderCatalog: (controls: unknown) => React.ReactNode; onRegistryChange?: () => void; onCreateAgent?: () => void }) => {
    mockOnRegistryChange = onRegistryChange;
    return renderCatalog({ toolbar: <button type="button" data-tour="add-agent" onClick={onCreateAgent}>Add agent</button>, openAddAgent: jest.fn(), refresh: jest.fn(), renderAgent: (item: { _id: string; name: string }) => <div key={item._id}>{item.name}</div> });
  },
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
}));

jest.mock("@/store/chat-store", () => ({
  useChatStore: (selector: (state: unknown) => unknown) => selector({
    createConversation: mockCreateConversation,
  }),
}));

// DynamicAgentEditor pulls in react-markdown/react-syntax-highlighter, which
// is unrelated to search/pagination and breaks jsdom module transforms.
jest.mock("../DynamicAgentEditor", () => ({
  DynamicAgentEditor: ({
    agent,
    initialStep,
    onStepChange,
    onCancel,
  }: {
    agent?: DynamicAgentConfigWithPermissions | null;
    initialStep?: string;
    onStepChange?: (step: string) => void;
    onCancel: () => void;
  }) => (
    <div
      data-testid="dynamic-agent-editor"
      data-agent-id={agent?._id ?? ""}
      data-step={initialStep ?? ""}
    >
      <button type="button" onClick={() => onStepChange?.("tools")}>Editor tools step</button>
      <button type="button" onClick={onCancel}>Close editor</button>
    </div>
  ),
}));

import { DynamicAgentsTab } from "../DynamicAgentsTab";
import type { DynamicAgentConfigWithPermissions } from "@/types/dynamic-agent";

function makeAgent(overrides: Partial<DynamicAgentConfigWithPermissions> = {}): DynamicAgentConfigWithPermissions {
  return {
    _id: "agent-1",
    name: "Ops Helper",
    description: "Helps with ops",
    system_prompt: "You help.",
    allowed_tools: {},
    model: { id: "gpt-4o", provider: "openai" },
    visibility: "team",
    owner_team_slug: "platform",
    owner_team_id: "team-1",
    shared_with_teams: [],
    subagents: [],
    skills: [],
    ui: { gradient_theme: "default" },
    enabled: true,
    owner_id: "user-1",
    is_system: false,
    created_at: "2026-05-01T00:00:00Z",
    updated_at: "2026-05-01T00:00:00Z",
    permissions: { can_manage: true, can_write: true, can_discover: true },
    ...overrides,
  } as DynamicAgentConfigWithPermissions;
}

function jsonResponse(body: unknown) {
  return {
    json: async () => body,
  } as Response;
}

describe("DynamicAgentsTab search + pagination", () => {
  let fetchMock: jest.Mock;

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem("caipe:agent-catalog-view:test-user", "list");
    jest.useFakeTimers();
    mockPush.mockReset();
    mockCreateConversation.mockReset();
    mockCreateConversation.mockResolvedValue("conversation-1");
    fetchMock = jest.fn(() => {
      return Promise.resolve(
        jsonResponse({
          success: true,
          data: { items: [makeAgent()], total: 1 },
        }),
      );
    });
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("shows agent-shaped rows while the list is loading", async () => {
    let resolveFetch!: (response: Response) => void;
    fetchMock.mockImplementation(
      () => new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      }),
    );

    render(<DynamicAgentsTab />);

    expect(screen.getByTestId("agents-list-skeleton")).toBeInTheDocument();
    expect(screen.getByText("Loading agents...")).toBeInTheDocument();

    await act(async () => {
      resolveFetch(jsonResponse({
        success: true,
        data: { items: [makeAgent()], total: 1 },
      }));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.queryByTestId("agents-list-skeleton")).not.toBeInTheDocument();
    });
  });

  it("uses the selected card grid while agents are loading", async () => {
    localStorage.removeItem("caipe:agent-catalog-view:test-user");
    localStorage.setItem("caipe:agent-catalog-card-size:test-user", "comfortable");
    let resolveFetch!: (response: Response) => void;
    fetchMock.mockImplementation(
      () => new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      }),
    );

    render(<DynamicAgentsTab />);

    const skeleton = screen.getByTestId("agents-grid-skeleton");
    const cards = within(skeleton).getAllByRole("article", { hidden: true });
    const columns = cards[0].parentElement?.style.gridTemplateColumns;
    expect(columns).toBe("repeat(auto-fill,minmax(min(100%,440px),1fr))");
    expect(screen.queryByTestId("agents-list-skeleton")).not.toBeInTheDocument();

    await act(async () => {
      resolveFetch(jsonResponse({
        success: true,
        data: { items: [makeAgent()], total: 1 },
      }));
    });

    expect(screen.getByLabelText("Agent catalog").style.gridTemplateColumns).toBe(columns);
    expect(skeleton).not.toBeInTheDocument();
  });

  it("fetches agents on mount with default page and page_size params", async () => {
    render(<DynamicAgentsTab />);

    await act(async () => {
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/dynamic-agents?catalog=true&source=all&page=1&page_size=20");
    });
  });

  it("starts a chat with the selected row's agent", async () => {
    render(<DynamicAgentsTab />);

    const chatButton = await screen.findByRole("button", { name: "Chat with Ops Helper" });
    fireEvent.click(chatButton);

    await waitFor(() => {
      expect(mockCreateConversation).toHaveBeenCalledWith("agent-1");
      expect(mockPush).toHaveBeenCalledWith("/chat/conversation-1");
    });
  });

  it("debounces search input and calls fetch with the search param after 300ms", async () => {
    render(<DynamicAgentsTab />);

    await act(async () => {
      await Promise.resolve();
    });

    fetchMock.mockClear();

    fireEvent.change(screen.getByPlaceholderText("Search by name or ID..."), {
      target: { value: "ops" },
    });

    // Not yet fired before debounce elapses.
    await act(async () => {
      jest.advanceTimersByTime(200);
      await Promise.resolve();
    });
    expect(fetchMock).not.toHaveBeenCalled();

    await act(async () => {
      jest.advanceTimersByTime(150);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/dynamic-agents?catalog=true&source=all&page=1&page_size=20&search=ops");
    });
  });

  it("resets to page 1 when the search changes while on a later page", async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        jsonResponse({
          success: true,
          data: { items: [makeAgent()], total: 100 },
        }),
      ),
    );

    render(<DynamicAgentsTab />);

    await act(async () => {
      await Promise.resolve();
    });

    // Move to page 2 via the page button.
    fireEvent.click(screen.getByText("2"));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenLastCalledWith("/api/dynamic-agents?catalog=true&source=all&page=2&page_size=20");
    });

    fetchMock.mockClear();

    fireEvent.change(screen.getByPlaceholderText("Search by name or ID..."), {
      target: { value: "ops" },
    });

    await act(async () => {
      jest.advanceTimersByTime(300);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/dynamic-agents?catalog=true&source=all&page=1&page_size=20&search=ops");
    });
  });

  it("calls fetch with the updated page when a page button is clicked", async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        jsonResponse({
          success: true,
          data: { items: [makeAgent()], total: 100 },
        }),
      ),
    );

    render(<DynamicAgentsTab />);

    await act(async () => {
      await Promise.resolve();
    });

    fetchMock.mockClear();
    fireEvent.click(screen.getByText("2"));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/dynamic-agents?catalog=true&source=all&page=2&page_size=20");
    });
  });

  it("calls fetch with the updated page_size and resets to page 1 when rows-per-page changes", async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        jsonResponse({
          success: true,
          data: { items: [makeAgent()], total: 100 },
        }),
      ),
    );

    render(<DynamicAgentsTab />);

    await act(async () => {
      await Promise.resolve();
    });

    // Move to page 2 first so we can assert the reset-to-1 behavior.
    fireEvent.click(screen.getByText("2"));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenLastCalledWith("/api/dynamic-agents?catalog=true&source=all&page=2&page_size=20");
    });
    const pageSizeSelect = await screen.findByRole("combobox", { name: "Agents per page" });

    fetchMock.mockClear();

    fireEvent.change(pageSizeSelect, { target: { value: "50" } });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/dynamic-agents?catalog=true&source=all&page=1&page_size=50");
    });
  });

  it("keeps the page-size selector available when all agents fit on one page", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ success: true, data: { items: [makeAgent()], total: 46 } }));
    render(<DynamicAgentsTab />);
    const pageSizeSelect = await screen.findByRole("combobox", { name: "Agents per page" });
    fireEvent.change(pageSizeSelect, { target: { value: "50" } });
    await waitFor(() => expect(fetchMock).toHaveBeenLastCalledWith("/api/dynamic-agents?catalog=true&source=all&page=1&page_size=50"));
    const updated = await screen.findByRole("combobox", { name: "Agents per page" });
    expect(updated).toHaveValue("50");
    expect(screen.queryByRole("button", { name: "2", exact: true })).not.toBeInTheDocument();
    fireEvent.change(updated, { target: { value: "10" } });
    await waitFor(() => expect(fetchMock).toHaveBeenLastCalledWith("/api/dynamic-agents?catalog=true&source=all&page=1&page_size=10"));
  });

  it("shows the no-results empty state for a search term, and Clear search resets search + refetches", async () => {
    fetchMock.mockImplementation((url: string) => {
      const isSearching = url.includes("search=zzz-no-match");
      return Promise.resolve(
        jsonResponse({
          success: true,
          data: {
            items: isSearching ? [] : [makeAgent()],
            total: isSearching ? 0 : 1,
          },
        }),
      );
    });

    render(<DynamicAgentsTab />);

    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.change(screen.getByPlaceholderText("Search by name or ID..."), {
      target: { value: "zzz-no-match" },
    });

    await act(async () => {
      jest.advanceTimersByTime(300);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenLastCalledWith(
        "/api/dynamic-agents?catalog=true&source=all&page=1&page_size=20&search=zzz-no-match",
      );
    });

    expect(await screen.findByText('No agents match "zzz-no-match"')).toBeInTheDocument();
    const clearButton = screen.getByRole("button", { name: "Clear search" });

    fetchMock.mockClear();
    fireEvent.click(clearButton);

    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByPlaceholderText("Search by name or ID...")).toHaveValue("");
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/dynamic-agents?catalog=true&source=all&page=1&page_size=20");
    });
    await screen.findByText("Ops Helper");
  });

  it("loads a directly linked agent and keeps its setup step and close action URL-controlled", async () => {
    const onSelectedAgentChange = jest.fn();
    const onSelectedAgentNameChange = jest.fn();
    const onStepChange = jest.fn();
    fetchMock.mockImplementation((url: string) => {
      if (url === "/api/dynamic-agents/agents/agent-1") {
        return Promise.resolve(jsonResponse({ success: true, data: makeAgent() }));
      }
      return Promise.resolve(
        jsonResponse({ success: true, data: { items: [makeAgent()], total: 1 } }),
      );
    });

    render(
      <DynamicAgentsTab
        selectedAgentId="agent-1"
        initialStep="instructions"
        onSelectedAgentChange={onSelectedAgentChange}
        onSelectedAgentNameChange={onSelectedAgentNameChange}
        onStepChange={onStepChange}
      />,
    );

    const editor = await screen.findByTestId("dynamic-agent-editor");
    expect(fetchMock).toHaveBeenCalledWith("/api/dynamic-agents/agents/agent-1");
    expect(editor).toHaveAttribute("data-agent-id", "agent-1");
    expect(editor).toHaveAttribute("data-step", "instructions");
    expect(onSelectedAgentNameChange).toHaveBeenCalledWith("Ops Helper");

    fireEvent.click(screen.getByRole("button", { name: "Editor tools step" }));
    expect(onStepChange).toHaveBeenCalledWith("tools");

    fireEvent.click(screen.getByRole("button", { name: "Close editor" }));
    expect(onSelectedAgentChange).toHaveBeenCalledWith(null);
    expect(onSelectedAgentNameChange).toHaveBeenCalledWith(null);
  });

  it("shows an editor-shaped skeleton while a directly linked agent loads", async () => {
    let resolveAgent!: (response: Response) => void;
    fetchMock.mockImplementation((url: string) => {
      if (url === "/api/dynamic-agents/agents/agent-1") {
        return new Promise<Response>((resolve) => {
          resolveAgent = resolve;
        });
      }
      return Promise.resolve(
        jsonResponse({ success: true, data: { items: [makeAgent()], total: 1 } }),
      );
    });

    render(<DynamicAgentsTab selectedAgentId="agent-1" />);

    expect(screen.getByTestId("agent-editor-skeleton")).toBeInTheDocument();
    expect(screen.getByText("Loading agent...")).toBeInTheDocument();

    await act(async () => {
      resolveAgent(jsonResponse({ success: true, data: makeAgent() }));
      await Promise.resolve();
    });

    expect(await screen.findByTestId("dynamic-agent-editor")).toBeInTheDocument();
    expect(screen.queryByTestId("agent-editor-skeleton")).not.toBeInTheDocument();
  });

  it("keeps the selected row open when the page adds the agent ID to the URL", async () => {
    const onSelectedAgentChange = jest.fn();
    const { rerender } = render(
      <DynamicAgentsTab onSelectedAgentChange={onSelectedAgentChange} />,
    );

    fireEvent.click(await screen.findByText("Ops Helper"));

    expect(onSelectedAgentChange).toHaveBeenCalledWith("agent-1");
    expect(screen.getByTestId("dynamic-agent-editor")).toHaveAttribute(
      "data-agent-id",
      "agent-1",
    );

    fetchMock.mockClear();
    rerender(
      <DynamicAgentsTab
        selectedAgentId="agent-1"
        onSelectedAgentChange={onSelectedAgentChange}
      />,
    );

    expect(fetchMock).not.toHaveBeenCalledWith("/api/dynamic-agents/agents/agent-1");
    expect(screen.getByTestId("dynamic-agent-editor")).toHaveAttribute(
      "data-agent-id",
      "agent-1",
    );
  });
  it("no longer renders the autonomous enablement or task controls", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          items: [
            makeAgent({
              _id: "deploy-agent",
              name: "Deploy Agent",
              owner_team_slug: "primary",
              permissions: {
                can_manage: true,
                can_write: true,
                can_discover: true,
              },
            }),
          ],
          total: 1,
        },
      }),
    );

    render(<DynamicAgentsTab />);
    await act(async () => {
      await Promise.resolve();
    });

    await waitFor(() => expect(screen.getByText("Deploy Agent")).toBeInTheDocument());
    expect(screen.queryByLabelText(/enable autonomous/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/disable autonomous/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/autonomous status/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/manage autonomous tasks/i)).not.toBeInTheDocument();
  });

  it.each([true, false])("includes the published blueprint when toggling an SDK agent from enabled=%s", async (enabled) => {
    const blueprint = { id: "example-agent", harness: { id: "example_sdk", profile_id: "example", options: {} } };
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/harness-engine/agents/example-agent") return { ok: true, json: async () => ({ success: true, data: { version: { blueprint } } }) };
      if (init?.method === "PUT") return jsonResponse({ success: true });
      return jsonResponse({ success: true, data: { items: [makeAgent({ _id: "example-agent", name: "Example", execution_harness_id: "example_sdk", enabled })], total: 1 } });
    });
    render(<DynamicAgentsTab />);
    fireEvent.click(await screen.findByRole("button", { name: enabled ? "Active" : "Disabled", exact: true }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/dynamic-agents?id=example-agent", expect.objectContaining({ method: "PUT" })));
    const request = fetchMock.mock.calls.find(([, init]) => init?.method === "PUT");
    expect(JSON.parse(request[1].body)).toEqual({ enabled: !enabled, harness_save: { blueprint } });
  });

  it("keeps the saved SDK state if its published blueprint cannot be loaded", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith("/api/harness-engine/")) return { ok: false, json: async () => ({ success: false, error: "Execution configuration is unavailable" }) };
      return jsonResponse({ success: true, data: { items: [makeAgent({ _id: "example-agent", name: "Example", execution_harness_id: "example_sdk" })], total: 1 } });
    });
    render(<DynamicAgentsTab />);
    fireEvent.click(await screen.findByRole("button", { name: "Active", exact: true }));
    expect(await screen.findByText("Execution configuration is unavailable")).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
  });

  it("switches to compact cards without refetching or losing agent management", async () => {
    render(<DynamicAgentsTab />);
    await screen.findByText("Ops Helper");
    const before = fetchMock.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Grid", exact: true }));
    expect(screen.getByRole("article", { name: "Ops Helper" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Execution harness: LangChain Deep Agents" })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(before);
    fireEvent.click(screen.getByRole("button", { name: "Details for Ops Helper" }));
    expect(screen.getByRole("dialog", { name: "Ops Helper" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete Ops Helper" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open agent" }));
    expect(screen.getByTestId("dynamic-agent-editor")).toBeInTheDocument();
  });

  it("resizes cards without refetching and retains the choice when switching views", async () => {
    render(<DynamicAgentsTab />);
    await screen.findByText("Ops Helper");
    fireEvent.click(screen.getByRole("button", { name: "Grid", exact: true }));
    const before = fetchMock.mock.calls.length;
    const slider = screen.getByRole("slider", { name: "Card size" });
    expect(slider).toHaveAttribute("aria-valuetext", "Balanced");
    fireEvent.change(slider, { target: { value: "2" } });
    expect(slider).toHaveAttribute("aria-valuetext", "Comfortable");
    expect(localStorage.getItem("caipe:agent-catalog-card-size:test-user")).toBe("comfortable");
    fireEvent.click(screen.getByRole("button", { name: "List", exact: true }));
    expect(screen.queryByRole("slider", { name: "Card size" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Grid", exact: true }));
    expect(screen.getByRole("slider", { name: "Card size" })).toHaveAttribute("aria-valuetext", "Comfortable");
    expect(fetchMock).toHaveBeenCalledTimes(before);
    expect(screen.getByRole("button", { name: "Chat with Ops Helper" })).toBeEnabled();
  });

  it("uses routed creation state after the registry chooses creation so browser Back closes the builder", async () => {
    const onCreateAgent = jest.fn();
    const { rerender } = render(<DynamicAgentsTab creating={false} onCreateAgent={onCreateAgent} />);
    await screen.findByText("Ops Helper");
    const createButton = screen.getByRole("button", { name: "Add agent", exact: true });
    expect(createButton).toHaveAttribute("data-tour", "add-agent");
    fireEvent.click(createButton);
    expect(onCreateAgent).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("dynamic-agent-editor")).not.toBeInTheDocument();
    rerender(<DynamicAgentsTab creating onCreateAgent={onCreateAgent} />);
    expect(screen.getByTestId("dynamic-agent-editor")).toBeInTheDocument();
    rerender(<DynamicAgentsTab creating={false} onCreateAgent={onCreateAgent} />);
    expect(screen.queryByTestId("dynamic-agent-editor")).not.toBeInTheDocument();
    expect(screen.getByText("Ops Helper")).toBeInTheDocument();
  });

  it.each(["Open Ops Helper", "Edit Ops Helper"])("opens the builder directly with %s", async (name) => {
    render(<DynamicAgentsTab />);
    await screen.findByText("Ops Helper");
    fireEvent.click(screen.getByRole("button", { name: "Grid", exact: true }));
    fireEvent.click(screen.getByRole("button", { name, exact: true }));
    expect(screen.getByTestId("dynamic-agent-editor")).toHaveAttribute("data-agent-id", "agent-1");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("keeps grid Chat separate from opening the builder", async () => {
    render(<DynamicAgentsTab />);
    await screen.findByText("Ops Helper");
    fireEvent.click(screen.getByRole("button", { name: "Grid", exact: true }));
    fireEvent.click(screen.getByRole("button", { name: "Chat with Ops Helper", exact: true }));
    await waitFor(() => expect(mockCreateConversation).toHaveBeenCalledWith("agent-1"));
    expect(screen.queryByTestId("dynamic-agent-editor")).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("keeps disabled grid Chat from opening the builder", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ success: true, data: { items: [makeAgent({ enabled: false })], total: 1 } }));
    render(<DynamicAgentsTab />);
    await screen.findByText("Ops Helper");
    fireEvent.click(screen.getByRole("button", { name: "Grid", exact: true }));
    fireEvent.click(screen.getByRole("button", { name: "Chat with Ops Helper", exact: true }));
    expect(mockCreateConversation).not.toHaveBeenCalled();
    expect(screen.queryByTestId("dynamic-agent-editor")).not.toBeInTheDocument();
  });

  it("requests the connected source while preserving the chosen List view", async () => {
    render(<DynamicAgentsTab />);
    await screen.findByText("Ops Helper");
    fireEvent.click(screen.getByRole("button", { name: "Connected", exact: true }));
    await waitFor(() => expect(fetchMock).toHaveBeenLastCalledWith("/api/dynamic-agents?catalog=true&source=connected&page=1&page_size=20"));
    expect(screen.getByRole("button", { name: "List", exact: true })).toHaveAttribute("aria-pressed", "true");
  });


  it.each([20, 0])("recovers after a registry mutation reduces the total to %s on a later page", async remaining => {
    let removed = false;
    const connected = (index: number) => ({ _id: `remote-${index}`, name: `Remote ${index}`, catalog_source: "a2a", timeout_seconds: 120 });
    fetchMock.mockImplementation(async (url: string) => {
      const query = new URL(url, "http://localhost").searchParams;
      const page = Number(query.get("page"));
      const items = removed ? (page === 1 ? Array.from({ length: remaining }, (_, i) => connected(i)) : [])
        : page === 1 ? Array.from({ length: 20 }, (_, i) => connected(i)) : [connected(20)];
      return jsonResponse({ success: true, data: { items, total: removed ? remaining : 21 } });
    });
    render(<DynamicAgentsTab />);
    await screen.findByText("Remote 0");
    fireEvent.click(screen.getByRole("button", { name: "2", exact: true }));
    await screen.findByText("Remote 20");
    removed = true;
    act(() => mockOnRegistryChange?.());
    await waitFor(() => expect(fetchMock).toHaveBeenLastCalledWith("/api/dynamic-agents?catalog=true&source=all&page=1&page_size=20"));
    if (remaining) {
      expect(await screen.findByText("Remote 0")).toBeInTheDocument();
      expect(screen.queryByText("Remote 20")).not.toBeInTheDocument();
    } else expect(await screen.findByText("No agents yet")).toBeInTheDocument();
  });

  it.each(["denial", "network"])("shows a %s delete failure and allows dismiss/retry inside the details dialog", async failure => {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === "DELETE") {
        if (failure === "network") throw new Error("Connection unavailable");
        return jsonResponse({ success: false, error: "Delete denied" });
      }
      return jsonResponse({ success: true, data: { items: [makeAgent()], total: 1 } });
    });
    render(<DynamicAgentsTab />);
    await screen.findByText("Ops Helper");
    fireEvent.click(screen.getByRole("button", { name: "Grid", exact: true }));
    fireEvent.click(screen.getByRole("button", { name: "Details for Ops Helper" }));
    const dialog = screen.getByRole("dialog", { name: "Ops Helper" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete Ops Helper" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm delete Ops Helper" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(failure === "network" ? "Connection unavailable" : "Delete denied");
    fireEvent.click(within(dialog).getByRole("button", { name: "Dismiss", exact: true }));
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Confirm delete Ops Helper" })).toBeEnabled();
    expect(screen.queryByTestId("dynamic-agent-editor")).not.toBeInTheDocument();
  });

});
