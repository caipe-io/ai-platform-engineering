import React from "react";
import { fireEvent,render,screen,within } from "@testing-library/react";
import type { Config } from "@/lib/config";

// assisted-by Codex Codex-sonnet-4-6

let mockIsAdmin = false;
let mockAdminTabGates = { audit_logs: false, dynamic_agent_conversations: false };
let mockSearchParams = new URLSearchParams();
let mockHasUnsavedChanges = false;
let mockSuggestionsShortcutEnabled = false;
const mockPush = jest.fn();
const mockReplace = jest.fn();
const mockBack = jest.fn();
const mockSetUnsaved = jest.fn();

jest.mock("@/lib/config", () => {
  const config = jest.requireActual<typeof import("@/lib/config")>("@/lib/config");
  return {
    ...config,
    getConfig: (key: keyof Config) => key === "agentSuggestionsShortcutEnabled"
      ? mockSuggestionsShortcutEnabled
      : config.getConfig(key),
  };
});

jest.mock("@/hooks/use-admin-role", () => ({
  useAdminRole: () => ({ isAdmin: mockIsAdmin, loading: false }),
}));

jest.mock("@/hooks/useAdminTabGates", () => ({
  useAdminTabGates: () => ({ gates: mockAdminTabGates, loading: false, error: null }),
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, replace: mockReplace, back: mockBack }),
  usePathname: () => "/dynamic-agents",
  useSearchParams: () => mockSearchParams,
}));

jest.mock("@/components/auth-guard", () => ({
  AuthGuard: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

jest.mock("@/components/dynamic-agents/DynamicAgentsTab", () => ({
  DynamicAgentsTab: function DynamicAgentsTabMock({
    selectedAgentId,
    creating,
    onCreateAgent,
    initialStep,
    onSelectedAgentChange,
    onSelectedAgentNameChange,
    onStepChange,
  }: {
    selectedAgentId?: string | null;
    creating?: boolean;
    onCreateAgent?: () => void;
    initialStep?: string;
    onSelectedAgentChange?: (id: string | null) => void;
    onSelectedAgentNameChange?: (name: string | null) => void;
    onStepChange?: (step: string) => void;
  }) {
    React.useEffect(() => {
      onSelectedAgentNameChange?.(selectedAgentId ? "Example Agent" : null);
    }, [onSelectedAgentNameChange, selectedAgentId]);

    return (
      <div
        data-testid="dynamic-agents-tab"
        data-selected-id={selectedAgentId ?? ""}
        data-creating={String(Boolean(creating))}
        data-step={initialStep ?? ""}
      >
        DynamicAgentsTab
        <button type="button" onClick={onCreateAgent}>Create CAIPE Agent</button>
        <button type="button" onClick={() => onSelectedAgentChange?.(null)}>Close builder</button>
        <button type="button" onClick={() => onStepChange?.("tools")}>
          Open tools step
        </button>
        <button type="button" onClick={() => onSelectedAgentChange?.("agent-ops")}>
          Open agent editor
        </button>
      </div>
    );
  },
}));

jest.mock("@/components/dynamic-agents/MCPServersTab", () => ({
  MCPServersTab: function MCPServersTabMock({
    selectedServerId,
    onSelectedServerChange,
    onSelectedServerNameChange,
  }: {
    selectedServerId?: string | null;
    onSelectedServerChange?: (id: string | null) => void;
    onSelectedServerNameChange?: (name: string | null) => void;
  }) {
    React.useEffect(() => {
      onSelectedServerNameChange?.(selectedServerId ? "Example MCP Server" : null);
    }, [onSelectedServerNameChange, selectedServerId]);

    return (
      <div data-testid="mcp-servers-tab" data-selected-id={selectedServerId ?? ""}>
        MCPServersTab
        <button type="button" onClick={() => onSelectedServerChange?.("mcp-jira")}>
          Open server editor
        </button>
      </div>
    );
  },
}));

jest.mock("@/components/dynamic-agents/LLMProvidersTab", () => ({
  LLMProvidersTab: () => <div data-testid="model-providers-tab">LLMProvidersTab</div>,
}));

jest.mock("@/components/dynamic-agents/RemoteAgentsTab", () => ({
  RemoteAgentsTab: () => <div data-testid="remote-agents-tab">RemoteAgentsTab</div>,
}));

jest.mock("@/components/dynamic-agents/LLMModelsTab", () => ({
  LLMModelsTab: ({
    selectedModelId,
    onSelectedModelChange,
  }: {
    selectedModelId?: string | null;
    onSelectedModelChange?: (id: string | null) => void;
  }) => (
    <div data-testid="llm-models-tab" data-selected-id={selectedModelId ?? ""}>
      LLMModelsTab
      <button type="button" onClick={() => onSelectedModelChange?.("openai/gpt-4o")}>
        Open model editor
      </button>
    </div>
  ),
}));

jest.mock("@/components/dynamic-agents/ConversationsTab", () => ({
  ConversationsTab: () => <div data-testid="conversations-tab">ConversationsTab</div>,
}));

jest.mock("@/store/unsaved-changes-store", () => ({
  useUnsavedChangesStore: Object.assign(
    () => ({ hasUnsavedChanges: mockHasUnsavedChanges }),
    {
      getState: () => ({
        hasUnsavedChanges: mockHasUnsavedChanges,
        setUnsaved: mockSetUnsaved,
      }),
    }
  ),
}));

import DynamicAgentsPage from "../page";

describe("DynamicAgentsPage", () => {
  beforeEach(() => {
    mockIsAdmin = false;
    mockAdminTabGates = { audit_logs: false, dynamic_agent_conversations: false };
    mockSearchParams = new URLSearchParams();
    mockHasUnsavedChanges = false;
    mockSuggestionsShortcutEnabled = false;
    mockPush.mockClear();
    mockReplace.mockClear();
    mockBack.mockClear();
    mockSetUnsaved.mockClear();
  });

  it("hides the prompt suggestions shortcut by default", () => {
    render(<DynamicAgentsPage />);

    expect(screen.queryByRole("link", { name: "Prompt suggestions" })).not.toBeInTheDocument();
  });

  it("links to all prompt suggestions from the agent catalog when enabled", () => {
    mockSuggestionsShortcutEnabled = true;
    render(<DynamicAgentsPage />);

    expect(screen.getByRole("link", { name: "Prompt suggestions" }))
      .toHaveAttribute("href", "/dynamic-agents/suggestions");
  });

  it("protects unsaved changes before opening an agent’s prompt suggestions", () => {
    mockSuggestionsShortcutEnabled = true;
    mockSearchParams = new URLSearchParams("tab=agents&agent=example-agent");
    mockHasUnsavedChanges = true;
    render(<DynamicAgentsPage />);

    const link = screen.getByRole("link", { name: "Prompt suggestions" });
    expect(link).toHaveAttribute("href", "/dynamic-agents/suggestions?agentId=example-agent");
    fireEvent.click(link);
    expect(mockPush).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(mockSetUnsaved).not.toHaveBeenCalled();
    fireEvent.click(link);
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(mockSetUnsaved).toHaveBeenCalledWith(false);
    expect(mockPush).toHaveBeenCalledWith("/dynamic-agents/suggestions?agentId=example-agent");
  });

  it("adds creation to history and returns to the catalog when closing it", () => {
    mockSearchParams = new URLSearchParams("tab=agents");
    const { rerender } = render(<DynamicAgentsPage />);
    fireEvent.click(screen.getByRole("button", { name: "Create CAIPE Agent" }));
    expect(mockPush).toHaveBeenLastCalledWith("/dynamic-agents?tab=agents&create=true&step=basic");
    mockSearchParams = new URLSearchParams("tab=agents&create=true&step=basic");
    rerender(<DynamicAgentsPage />);
    expect(screen.getByTestId("dynamic-agents-tab")).toHaveAttribute("data-creating", "true");
    fireEvent.click(screen.getByRole("button", { name: "Close builder" }));
    expect(mockBack).toHaveBeenCalledTimes(1);
    mockSearchParams = new URLSearchParams("tab=agents");
    rerender(<DynamicAgentsPage />);
    expect(screen.getByTestId("dynamic-agents-tab")).toHaveAttribute("data-creating", "false");
  });

  it("closes a direct creation link to Agents instead of an unrelated history entry", () => {
    mockSearchParams = new URLSearchParams("tab=agents&create=true&step=basic");
    render(<DynamicAgentsPage />);
    fireEvent.click(screen.getByRole("button", { name: "Close builder" }));
    expect(mockBack).not.toHaveBeenCalled();
    expect(mockReplace).toHaveBeenLastCalledWith("/dynamic-agents?tab=agents");
  });

  it("replaces creation steps without adding extra history entries", () => {
    mockSearchParams = new URLSearchParams("tab=agents&create=true&step=basic");
    render(<DynamicAgentsPage />);
    fireEvent.click(screen.getByRole("button", { name: "Open tools step" }));
    expect(mockReplace).toHaveBeenLastCalledWith("/dynamic-agents?tab=agents&create=true&step=tools");
    expect(mockPush).not.toHaveBeenCalled();
    const navigation = screen.getByRole("navigation", { name: "Agent sections" });
    fireEvent.click(within(navigation).getByRole("button", { name: /MCP Servers/ }));
    expect(mockPush).toHaveBeenLastCalledWith("/dynamic-agents?tab=mcp-servers");
  });

  it("renders the OpenFGA-filtered Agents surface for non-admin users", () => {
    render(<DynamicAgentsPage />);

    expect(screen.getByRole("heading", { level: 1,name: "Agents" })).toBeInTheDocument();
    expect(
      screen.getByText("Build, connect, and chat with your team’s agents."),
    ).toBeInTheDocument();
    const breadcrumb = screen.getByRole("navigation",{ name: "Breadcrumb" });
    expect(within(breadcrumb).getByRole("link",{ name: "Home" })).toHaveAttribute("href","/");
    expect(within(breadcrumb).getByRole("link",{ name: "Agents" })).toHaveAttribute(
      "aria-current",
      "page",
    );

    const navigation = screen.getByRole("navigation", { name: "Agent sections" });
    expect(within(navigation).getByRole("button", { name: "Agents", exact: true })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(within(navigation).getByRole("button", { name: /MCP Servers/i })).toBeInTheDocument();
    expect(within(navigation).getByRole("button", { name: "Models" })).toBeInTheDocument();
    expect(within(navigation).queryByRole("button", { name: /Conversations/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
    expect(screen.queryByTestId("conversations-tab")).not.toBeInTheDocument();
    expect(screen.queryByText("Access Denied")).not.toBeInTheDocument();
  });

  it("falls back to Agents when a hidden Conversations deep link is requested", () => {
    mockSearchParams = new URLSearchParams("tab=conversations");

    render(<DynamicAgentsPage />);

    expect(screen.getByTestId("dynamic-agents-tab")).toBeInTheDocument();
    expect(screen.queryByTestId("conversations-tab")).not.toBeInTheDocument();
  });

  it("shows Conversations for admins with Dynamic Agent conversation access", () => {
    mockIsAdmin = true;
    mockAdminTabGates = { audit_logs: false, dynamic_agent_conversations: true };

    render(<DynamicAgentsPage />);

    expect(
      within(screen.getByRole("navigation", { name: "Agent sections" })).getByRole(
        "button",
        { name: /Conversations/i },
      ),
    ).toBeInTheDocument();
  });

  it("discloses separate provider and model destinations without navigating", () => {
    render(<DynamicAgentsPage />);

    const navigation = screen.getByRole("navigation", { name: "Agent sections" });
    const modelsDisclosure = within(navigation).getByRole("button", {
      name: "Models",
    });
    expect(modelsDisclosure).toHaveAttribute("aria-expanded", "false");
    expect(within(navigation).queryByRole("button", { name: /Model Providers/ })).not.toBeInTheDocument();

    fireEvent.click(modelsDisclosure);

    expect(modelsDisclosure).toHaveAttribute("aria-expanded", "true");
    expect(within(navigation).getByRole("button", { name: /Model Providers/ })).toBeInTheDocument();
    expect(within(navigation).getByRole("button", { name: "LLM Models" })).toBeInTheDocument();
    expect(mockPush).not.toHaveBeenCalled();
  });

  it("renders Model Providers as its own deep-linked view", () => {
    mockSearchParams = new URLSearchParams("tab=model-providers");

    render(<DynamicAgentsPage />);

    expect(screen.getByTestId("model-providers-tab")).toBeInTheDocument();
    expect(screen.queryByTestId("llm-models-tab")).not.toBeInTheDocument();
    const navigation = screen.getByRole("navigation", { name: "Agent sections" });
    expect(within(navigation).getByRole("button", { name: /Model Providers/ })).toHaveAttribute(
      "aria-current",
      "page",
    );
    const breadcrumb = screen.getByRole("navigation",{ name: "Breadcrumb" });
    expect(within(breadcrumb).getByRole("link",{ name: "Agents" })).toHaveAttribute(
      "href",
      "/dynamic-agents?tab=agents",
    );
    expect(within(breadcrumb).getByRole("link",{ name: "Models" })).toHaveAttribute(
      "href",
      "/dynamic-agents?tab=model-providers",
    );
    expect(within(breadcrumb).getByRole("link",{ name: "Model Providers" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("allows OpenFGA-authorized users to deep link to Conversations", () => {
    mockIsAdmin = true;
    mockAdminTabGates = { audit_logs: false, dynamic_agent_conversations: true };
    mockSearchParams = new URLSearchParams("tab=conversations");

    render(<DynamicAgentsPage />);

    expect(screen.getByTestId("conversations-tab")).toBeInTheDocument();
  });

  it("passes an agent deep link and setup step into the editor surface", () => {
    mockSearchParams = new URLSearchParams("tab=agents&agent=agent-ops&step=instructions");

    render(<DynamicAgentsPage />);

    expect(screen.getByTestId("dynamic-agents-tab")).toHaveAttribute("data-selected-id", "agent-ops");
    expect(screen.getByTestId("dynamic-agents-tab")).toHaveAttribute("data-step", "instructions");
  });

  it("includes the selected agent name in the breadcrumb", () => {
    mockSearchParams = new URLSearchParams("tab=agents&agent=agent-ops&step=basic");

    render(<DynamicAgentsPage />);

    const breadcrumb = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(within(breadcrumb).getByRole("link", { name: "Example Agent" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("includes the selected MCP server name in the breadcrumb", () => {
    mockSearchParams = new URLSearchParams("tab=mcp-servers&server=mcp-example");

    render(<DynamicAgentsPage />);

    const breadcrumb = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(within(breadcrumb).getByRole("link", { name: "Example MCP Server" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("updates the current agent setup step in the URL", () => {
    mockSearchParams = new URLSearchParams("tab=agents&agent=agent-ops&step=basic");

    render(<DynamicAgentsPage />);
    fireEvent.click(screen.getByRole("button", { name: "Open tools step" }));

    expect(mockReplace).toHaveBeenCalledWith(
      "/dynamic-agents?tab=agents&agent=agent-ops&step=tools",
    );
  });

  it.each([
    ["mcp-servers", "server", "mcp-jira", "mcp-servers-tab"],
    ["llm-models", "model", "openai/gpt-4o", "llm-models-tab"],
  ])("passes a selected %s resource from the URL", (tab, key, id, testId) => {
    const params = new URLSearchParams({ tab, [key]: id });
    mockSearchParams = params;

    render(<DynamicAgentsPage />);

    expect(screen.getByTestId(testId)).toHaveAttribute("data-selected-id", id);
  });

  it.each([
    ["agents", "Open agent editor", "/dynamic-agents?tab=agents&agent=agent-ops&step=basic"],
    ["mcp-servers", "Open server editor", "/dynamic-agents?tab=mcp-servers&server=mcp-jira"],
    ["llm-models", "Open model editor", "/dynamic-agents?tab=llm-models&model=openai%2Fgpt-4o"],
  ])("adds the selected %s resource to the URL", (tab, buttonName, expectedHref) => {
    mockSearchParams = new URLSearchParams({ tab });
    render(<DynamicAgentsPage />);

    fireEvent.click(screen.getByRole("button", { name: buttonName }));

    expect(mockPush).toHaveBeenCalledWith(expectedHref);
  });

  it("clears resource and setup parameters when switching top-level tabs", () => {
    mockSearchParams = new URLSearchParams("tab=agents&agent=agent-ops&step=advanced");
    render(<DynamicAgentsPage />);

    const navigation = screen.getByRole("navigation", { name: "Agent sections" });
    fireEvent.click(within(navigation).getByRole("button", { name: /MCP Servers/i }));

    expect(mockPush).toHaveBeenCalledWith("/dynamic-agents?tab=mcp-servers");
  });

  it("opens the unified Agents catalog through legacy Remote Agents URLs", () => {
    mockSearchParams = new URLSearchParams("tab=remote-agents");
    render(<DynamicAgentsPage />);
    expect(screen.getByTestId("dynamic-agents-tab")).toBeInTheDocument();
    expect(screen.queryByTestId("remote-agents-tab")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Agents" })).toBeInTheDocument();
  });
});
