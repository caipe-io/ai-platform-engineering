import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SetupWizardDialog, SetupWizardGate, SetupWizardSettings } from "../SetupWizard";

const mockPush = jest.fn();
let mockSearchParams = new URLSearchParams();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
  usePathname: () => "/",
  useSearchParams: () => mockSearchParams,
}));

jest.mock("@/hooks/use-admin-role", () => ({
  useAdminRole: () => ({ isAdmin: true, loading: false }),
}));

jest.mock("@/lib/config", () => ({
  getConfig: (key: string) => key === "setupWizardEnabled" ? true : undefined,
  getLogoFilterClass: () => "",
}));

jest.mock("@/components/ui/caipe-spinner", () => ({
  CAIPESpinner: ({ message }: { message?: string }) => <div>{message ?? "Loading"}</div>,
}));

const setupPayload = {
  success: true,
  data: {
    auto_start: false,
    enabled: true,
    fresh_install: false,
    inventory: {
      agents: 1,
      custom_agents: 1,
      conversations: 1,
      knowledge_sources: 0,
      mcp_servers: 1,
      models: 1,
      users: 1,
    },
    state: {
      version: 1,
      status: "completed",
      current_step: 5,
      completed_steps: [1, 2, 3, 4, 5],
      skipped_steps: [],
      created_agent_id: "agent-sre-starter",
      completed_at: "2026-09-17T00:00:00.000Z",
      run_count: 1,
    },
  },
};

function response(data: unknown, status = 200): Promise<Response> {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
  } as Response);
}

describe("SetupWizardSettings", () => {
  beforeEach(() => {
    mockPush.mockClear();
    mockSearchParams = new URLSearchParams();
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/admin/setup-wizard" && init?.method === "PATCH") {
        return response({
          success: true,
          data: {
            state: {
              ...setupPayload.data.state,
              status: "in_progress",
              current_step: 1,
              completed_steps: [],
            },
          },
        });
      }
      if (url === "/api/admin/setup-wizard") return response(setupPayload);
      if (url.startsWith("/api/platform/health")) {
        return response({
          status: "healthy",
          capabilities: [{
            id: "dynamic-agents",
            label: "Dynamic Agents",
            status: "healthy",
            detail: "Runtime reachable",
            required: true,
          }],
          probes: [{
            id: "rebac-migrations",
            label: "RBAC Migrations",
            group: "bootstrap",
            status: "warning",
            detail: "2 blocking migrations pending",
            target: "release",
            remediation: {
              label: "Migration Assistant",
              href: "/admin/security/access-operations?operationsTab=migrations",
              description: "Review pending migrations",
            },
          }],
        });
      }
      if (url.startsWith("/api/llm-models")) {
        return response({ success: true, data: { items: [{ _id: "model-primary", name: "Primary", provider: "openai" }] } });
      }
      if (url.startsWith("/api/mcp-servers")) {
        return response({ success: true, data: { items: [{ _id: "netutils", name: "Network utilities", enabled: true }] } });
      }
      if (url === "/api/credentials/connections") {
        return response({ success: true, data: [{ id: "connection-github", provider: "github", status: "connected" }] });
      }
      if (url === "/api/credentials/oauth-connectors") {
        return response({ success: true, data: [
          { id: "connector-github", name: "GitHub", provider: "github", enabled: true },
          { id: "connector-notion", name: "Notion", provider: "notion", enabled: true },
        ] });
      }
      return response({ error: "Not found" }, 404);
    }) as jest.Mock;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ["not_started", "Start setup"],
    ["in_progress", "Resume setup"],
    ["dismissed", "Resume setup"],
    ["completed", "Run setup again"],
  ])("recovers from a failed status lookup and restores %s", async (status, action) => {
    const fetchStatus = global.fetch as jest.Mock;
    const retry = Promise.withResolvers<Response>();
    fetchStatus
      .mockImplementationOnce(() => response({ error: "Setup status unavailable" }, 503))
      .mockReturnValueOnce(retry.promise);

    render(<SetupWizardSettings />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Setup status unavailable");
    expect(screen.queryByRole("button", { name: action })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.getByRole("status")).toHaveTextContent("Loading setup status...");
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: action })).not.toBeInTheDocument();
    expect(fetchStatus.mock.calls).toEqual([
      ["/api/admin/setup-wizard", { cache: "no-store" }],
      ["/api/admin/setup-wizard", { cache: "no-store" }],
    ]);

    retry.resolve(await response({
      ...setupPayload,
      data: { ...setupPayload.data, state: { ...setupPayload.data.state, status } },
    }));

    expect(await screen.findByRole("button", { name: action })).toBeEnabled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText("Loading setup status...")).not.toBeInTheDocument();
  });

  it("offers Retry again when a retried status lookup also fails", async () => {
    const fetchStatus = global.fetch as jest.Mock;
    fetchStatus
      .mockRejectedValueOnce(new Error("Connection lost"))
      .mockImplementationOnce(() => response({ error: "Setup status still unavailable" }, 503));

    render(<SetupWizardSettings readOnly />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Connection lost");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Setup status still unavailable");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: "Run setup again" })).toBeDisabled();
  });

  it("disables setup changes during View as simulation", async () => {
    render(<SetupWizardSettings readOnly />);
    expect(await screen.findByRole("button", { name: /run setup again/i })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /run setup again/i }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect((global.fetch as jest.Mock).mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(false);
  });

  it("removes the checklist and an open wizard when View as starts", async () => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/admin/setup-wizard" && !init?.method) return response({ ...setupPayload, data: { ...setupPayload.data,
        auto_start: true, state: { ...setupPayload.data.state, status: "in_progress", current_step: 1 },
      } });
      return originalFetch(input, init);
    }) as jest.Mock;
    const view = render(<SetupWizardGate />);
    fireEvent.click(await screen.findByRole("button", { name: "Resume setup" }));
    await screen.findByRole("heading", { name: "Welcome" });
    const mutations = () => (global.fetch as jest.Mock).mock.calls.filter(([, init]) => init?.method === "PATCH");
    const before = mutations().length;
    mockSearchParams = new URLSearchParams("simulate_type=user&simulate_id=example-user");
    view.rerender(<SetupWizardGate />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /resume setup|setup checklist/i })).not.toBeInTheDocument();
    expect(mutations()).toHaveLength(before);
  });

  it.each([undefined, 42, "", "   "])("rejects a smoke test with empty or non-text content: %p", async (content) => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/dynamic-agents") return response({ success: true, data: { _id: "example-agent" } }, 201);
      if (url === "/api/chat/conversations") return response({ success: true, data: { conversation: { _id: "example-chat" } } });
      if (url === "/api/v1/chat/invoke") return response({ success: true, content });
      return originalFetch(input, init);
    }) as jest.Mock;
    render(<SetupWizardDialog open onOpenChange={jest.fn()} />);
    await screen.findByRole("heading", { name: "Try your agent" });
    fireEvent.click(screen.getByRole("button", { name: /create agent and run test/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent("returned no reply");
    expect((global.fetch as jest.Mock).mock.calls.some(([, init]) => init?.method === "PATCH" && JSON.parse(String(init.body)).action === "complete")).toBe(false);
  });

  it("drops disabled and missing saved tools before creating a starter agent", async () => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/admin/setup-wizard" && !init?.method) return response({ ...setupPayload, data: { ...setupPayload.data,
        state: { ...setupPayload.data.state, selection: { mcp_server_ids: ["netutils", "disabled", "missing"], enable_knowledge_base: true } },
      } });
      if (url.startsWith("/api/mcp-servers")) return response({ success: true, data: { items: [
        { _id: "netutils", name: "Network utilities", enabled: true },
        { _id: "disabled", name: "Disabled", enabled: false },
        { _id: "knowledge-base", name: "Knowledge", enabled: false },
      ] } });
      if (url === "/api/dynamic-agents") return response({ error: "Stop after inspecting the request" }, 400);
      return originalFetch(input, init);
    }) as jest.Mock;
    render(<SetupWizardDialog open onOpenChange={jest.fn()} />);
    await screen.findByRole("heading", { name: "Try your agent" });
    fireEvent.click(screen.getByRole("button", { name: /create agent and run test/i }));
    await screen.findByRole("alert");
    const create = (global.fetch as jest.Mock).mock.calls.find(([url]) => url === "/api/dynamic-agents");
    expect(JSON.parse(create![1].body).allowed_tools).toEqual({ netutils: true });
  });

  it("saves progress instead of completing after a completed model selection changes", async () => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/admin/setup-wizard" && !init?.method) return response({ ...setupPayload, data: { ...setupPayload.data,
        state: { ...setupPayload.data.state, selection: { model_id: "model-primary", model_provider: "openai", recipe_id: "sre", mcp_server_ids: [] } },
      } });
      if (url.startsWith("/api/llm-models")) return response({ success: true, data: { items: [
        { _id: "model-primary", name: "Primary", provider: "openai" },
        { _id: "model-secondary", name: "Secondary", provider: "openai" },
      ] } });
      return originalFetch(input, init);
    }) as jest.Mock;
    render(<SetupWizardDialog open onOpenChange={jest.fn()} />);
    await screen.findByRole("heading", { name: "Try your agent" });
    fireEvent.click(screen.getByRole("button", { name: "Choose a model" }));
    fireEvent.click(screen.getByText("Change model"));
    fireEvent.click(screen.getByRole("combobox", { name: "AI model for your first agent" }));
    fireEvent.click(await screen.findByRole("option", { name: /Secondary/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save & minimize" }));
    await waitFor(() => expect((global.fetch as jest.Mock).mock.calls.some(([, init]) => {
      if (init?.method !== "PATCH") return false;
      const body = JSON.parse(String(init.body));
      return body.action === "progress" && body.selection?.model_id === "model-secondary";
    })).toBe(true));
    expect((global.fetch as jest.Mock).mock.calls.some(([, init]) => init?.method === "PATCH" && JSON.parse(String(init.body)).action === "complete")).toBe(false);
  });

  it("restarts from the checklist with exactly one reset request", async () => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/admin/setup-wizard" && !init?.method) return response({ ...setupPayload, data: { ...setupPayload.data,
        auto_start: true, state: { ...setupPayload.data.state, status: "not_started", current_step: 1 },
      } });
      return originalFetch(input, init);
    }) as jest.Mock;
    render(<SetupWizardGate />);
    const checklist = await screen.findByRole("button", { name: "Setup checklist" });
    expect(checklist).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(checklist);
    expect(checklist).toHaveAttribute("aria-expanded", "true");
    fireEvent.pointerDown(document.body);
    expect(checklist).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(checklist);
    fireEvent.click(screen.getByRole("button", { name: /restart platform setup/i }));
    await screen.findByRole("heading", { name: "Welcome" });
    await waitFor(() => expect(screen.getByRole("button", { name: /get started/i })).toBeEnabled());
    const resets = (global.fetch as jest.Mock).mock.calls.filter(([, init]) => init?.method === "PATCH" && JSON.parse(String(init.body)).action === "reset");
    expect(resets).toHaveLength(1);
  });

  it("does not prompt an existing installation without saved setup", async () => {
    global.fetch = jest.fn(() => response({ ...setupPayload, data: { ...setupPayload.data,
      auto_start: false, fresh_install: false, state: { ...setupPayload.data.state, status: "not_started" },
    } })) as jest.Mock;
    render(<SetupWizardGate />);
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: /resume setup|setup checklist/i })).not.toBeInTheDocument();
  });

  it.each(["conflict", "invoke", "completion"])("does not claim successful setup after %s failure", async (failure) => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/dynamic-agents") return response({ success: true, data: { _id: "example-agent" } }, failure === "conflict" ? 409 : 201);
      if (url === "/api/chat/conversations") return response({ success: true, data: { conversation: { _id: "example-chat" } } });
      if (url === "/api/v1/chat/invoke") return response(failure === "invoke" ? { success: false, error: "Example invoke failed" } : { success: true, content: "Example reply" });
      if (url === "/api/admin/setup-wizard" && init?.method === "PATCH" && JSON.parse(String(init.body)).action === "complete") return response({ error: "Example save failed" }, 500);
      return originalFetch(input, init);
    }) as jest.Mock;
    render(<SetupWizardDialog open onOpenChange={jest.fn()} />);
    await screen.findByRole("heading", { name: "Try your agent" });
    fireEvent.click(screen.getByRole("button", { name: /create agent and run test/i }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByText("Your starter agent is working")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Done" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /create agent and run test/i })).toBeEnabled();
    if (failure === "conflict") expect((global.fetch as jest.Mock).mock.calls.some(([url]) => url === "/api/v1/chat/invoke")).toBe(false);
  });

  it("creates a separate starter on a name conflict and tests only the returned ID", async () => {
    const originalFetch = global.fetch;
    let creates = 0;
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/dynamic-agents") {
        creates++;
        return creates === 1 ? response({ error: "Already exists" }, 409)
          : response({ success: true, data: { _id: "new-starter-id" } }, 201);
      }
      if (url === "/api/chat/conversations") return response({ success: true, data: { conversation: { _id: "example-chat" } } });
      if (url === "/api/v1/chat/invoke") return response({ success: true, content: "Ready" });
      return originalFetch(input, init);
    }) as jest.Mock;
    render(<SetupWizardDialog open onOpenChange={jest.fn()} />);
    await screen.findByRole("heading", { name: "Try your agent" });
    fireEvent.click(screen.getByRole("button", { name: /create agent and run test/i }));
    await screen.findByText("Your starter agent is working");
    const calls = (global.fetch as jest.Mock).mock.calls;
    const posts = calls.filter(([url]) => url === "/api/dynamic-agents");
    expect(posts).toHaveLength(2);
    const first = JSON.parse(posts[0][1].body);
    const second = JSON.parse(posts[1][1].body);
    const namePrefix = first.name + " ";
    expect(second.name.startsWith(namePrefix)).toBe(true);
    expect(second.name.slice(namePrefix.length)).toMatch(/^\([a-f0-9]{8}\)$/);
    expect({ ...second, name: first.name }).toEqual(first);
    expect(posts.every(([, init]) => init.method === "POST")).toBe(true);
    const invoke = calls.find(([url]) => url === "/api/v1/chat/invoke");
    expect(JSON.parse(invoke![1].body).agent_id).toBe("new-starter-id");
  });

  it("retries the smoke test using only this dialog's newly created, unchanged agent", async () => {
    const originalFetch = global.fetch;
    let invokes = 0;
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/dynamic-agents") return response({ success: true, data: { _id: "fresh-agent" } }, 201);
      if (url === "/api/chat/conversations") return response({ success: true, data: { conversation: { _id: "example-chat" } } });
      if (url === "/api/v1/chat/invoke") return ++invokes === 1
        ? response({ error: "Temporary failure" }, 503) : response({ success: true, content: "Ready" });
      return originalFetch(input, init);
    }) as jest.Mock;
    render(<SetupWizardDialog open onOpenChange={jest.fn()} />);
    await screen.findByRole("heading", { name: "Try your agent" });
    fireEvent.click(screen.getByRole("button", { name: /create agent and run test/i }));
    await screen.findByRole("alert");
    await waitFor(() => expect(screen.getByRole("button", { name: /create agent and run test/i })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: /create agent and run test/i }));
    await screen.findByText("Your starter agent is working");
    expect((global.fetch as jest.Mock).mock.calls.filter(([url]) => url === "/api/dynamic-agents")).toHaveLength(1);
    expect(invokes).toBe(2);
  });

  it("requires a confirmed created ID instead of falling back to an existing starter", async () => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => String(input) === "/api/dynamic-agents"
      ? response({ success: true, data: {} }, 201) : originalFetch(input, init)) as jest.Mock;
    render(<SetupWizardDialog open onOpenChange={jest.fn()} />);
    await screen.findByRole("heading", { name: "Try your agent" });
    fireEvent.click(screen.getByRole("button", { name: /create agent and run test/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent("not confirmed");
    expect((global.fetch as jest.Mock).mock.calls.some(([url]) => url === "/api/v1/chat/invoke")).toBe(false);
  });

  it("loads the selected model even when the optional MCP catalog fails", async () => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith("/api/mcp-servers")) return response({ error: "Example unavailable" }, 503);
      return originalFetch(input, init);
    }) as jest.Mock;
    render(<SetupWizardDialog open onOpenChange={jest.fn()} />);
    await screen.findByRole("heading", { name: "Try your agent" });
    expect(await screen.findByText(/MCP tools could not be loaded/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /create agent and run test/i })).toBeEnabled();
  });

  it("shows saved completion status and allows an admin to rerun setup", async () => {
    render(<SetupWizardSettings />);

    expect((await screen.findAllByText("Completed")).length).toBeGreaterThan(0);
    expect(screen.getByText("agent-sre-starter")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /run setup again/i }));

    expect(screen.getByRole("button", { name: /get started/i })).toBeDisabled();
    expect(await screen.findByRole("heading", { name: "Welcome" })).toBeInTheDocument();
    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        "/api/admin/setup-wizard",
        expect.objectContaining({ method: "PATCH" }),
      );
    });
  });

  it("keeps manual setup available when automatic prompting is disabled", async () => {
    const fetchMock = global.fetch as jest.Mock;
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      if (String(input) === "/api/admin/setup-wizard") {
        return response({
          ...setupPayload,
          data: {
            ...setupPayload.data,
            enabled: false,
            state: { ...setupPayload.data.state, status: "dismissed", current_step: 3 },
          },
        });
      }
      return response({ error: "Not found" }, 404);
    });

    render(<SetupWizardSettings />);

    const resume = await screen.findByRole("button", { name: /resume setup/i });
    expect(resume).toBeEnabled();
    expect(screen.getByText(/automatic guidance is turned off/i)).toBeInTheDocument();
  });

  it("lets an administrator exit setup without marking it complete", async () => {
    const onOpenChange = jest.fn();
    render(<SetupWizardDialog open onOpenChange={onOpenChange} />);

    expect(await screen.findByRole("heading", { name: "Try your agent" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Welcome" }));
    fireEvent.click(screen.getByRole("button", { name: "Exit setup" }));

    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith(
      "/api/admin/setup-wizard",
      expect.objectContaining({
        method: "PATCH",
        body: expect.stringContaining('"action":"dismiss"'),
      }),
    ));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("reveals optional capabilities only when requested", async () => {
    render(<SetupWizardDialog open onOpenChange={jest.fn()} />);

    expect(await screen.findByRole("heading", { name: "Try your agent" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Welcome" }));
    const details = screen.getByText("Optional capabilities").closest("details")!;
    expect(details.open).toBe(false);
    fireEvent.click(screen.getByText("Optional capabilities"));
    expect(details.open).toBe(true);
    expect(screen.getByRole("checkbox", { name: "Show Workflows in navigation" })).toBeInTheDocument();
  });

  it("keeps Keycloak and RBAC migrations visible in first-time readiness", async () => {
    render(<SetupWizardDialog open onOpenChange={jest.fn()} />);

    expect(await screen.findByRole("heading", { name: "Try your agent" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Welcome" }));
    expect(screen.getByText("Keycloak & RBAC migration")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Review migration" })).toHaveAttribute(
      "href",
      "/admin/security/access-operations?operationsTab=migrations",
    );
  });

  it("keeps the add-model flow available when a model was discovered", async () => {
    render(<SetupWizardDialog open onOpenChange={jest.fn()} />);

    expect(await screen.findByRole("heading", { name: "Try your agent" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Choose a model" }));

    fireEvent.click(screen.getByText("Provider help & advanced model registration"));

    expect(await screen.findByRole("button", { name: /add another model/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /add another model/i }));
    expect(screen.getByLabelText("Model ID")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add model" })).toBeDisabled();
  });

  it("expands and restores width without losing the current step or model", async () => {
    render(<SetupWizardDialog open onOpenChange={jest.fn()} />);
    await screen.findByRole("heading", { name: "Try your agent" });
    fireEvent.click(screen.getByRole("button", { name: "Choose a model" }));
    fireEvent.click(screen.getByRole("button", { name: "Expand setup width" }));
    expect(screen.getByRole("dialog")).toHaveClass("max-w-none");
    expect(screen.getByRole("button", { name: "Restore setup width" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("Primary")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Restore setup width" }));
    expect(screen.getByRole("dialog")).toHaveClass("max-w-5xl");
    expect(screen.getByRole("heading", { name: "Choose a model" })).toBeInTheDocument();
  });

  it("explains the model choice and puts the catalog behind Change model", async () => {
    render(<SetupWizardDialog open onOpenChange={jest.fn()} />);
    await screen.findByRole("heading", { name: "Try your agent" });
    fireEvent.click(screen.getByRole("button", { name: "Choose a model" }));
    expect(screen.getByText(/This choice applies to the starter agent/)).toBeInTheDocument();
    expect(screen.getByText(/Provider access has not been verified/)).toBeInTheDocument();
    expect(screen.getByRole("combobox").closest("details")).not.toHaveAttribute("open");
    fireEvent.click(screen.getByText("Change model"));
    expect(screen.getByRole("combobox", { name: "AI model for your first agent" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Use this AI & continue" })).toBeEnabled();
  });

  it("guides a deployment without models to provider access before registration", async () => {
    const fallback = global.fetch;
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => String(input).startsWith("/api/llm-models")
      ? response({ success: true, data: { items: [] } }) : fallback(input, init)) as jest.Mock;
    render(<SetupWizardDialog open onOpenChange={jest.fn()} />);
    await screen.findByRole("heading", { name: "Try your agent" });
    fireEvent.click(screen.getByRole("button", { name: "Choose a model" }));
    expect(screen.getByText("Let’s connect your first AI provider")).toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: "Configure provider access" })[0]).toHaveAttribute("href", "/dynamic-agents?tab=model-providers");
    expect(screen.getByRole("button", { name: "Use this AI & continue" })).toBeDisabled();
  });

  it("creates a starter agent and completes an end-to-end smoke test", async () => {
    const freshPayload = {
      ...setupPayload,
      data: {
        ...setupPayload.data,
        auto_start: true,
        fresh_install: true,
        state: {
          version: 1,
          status: "not_started",
          current_step: 1,
          completed_steps: [],
          skipped_steps: [],
          run_count: 0,
        },
      },
    };
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/admin/setup-wizard" && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as { action: string; current_step?: number };
        return response({
          success: true,
          data: {
            state: {
              ...freshPayload.data.state,
              status: body.action === "complete" ? "completed" : "in_progress",
              current_step: body.current_step ?? 1,
              created_agent_id: body.action === "complete" ? "agent-sre-starter" : undefined,
            },
          },
        });
      }
      if (url === "/api/admin/setup-wizard") return response(freshPayload);
      if (url.startsWith("/api/platform/health")) {
        return response({
          status: "healthy",
          capabilities: [{
            id: "dynamic-agents",
            label: "Dynamic Agents",
            status: "healthy",
            detail: "Runtime reachable",
            required: true,
          }],
        });
      }
      if (url.startsWith("/api/llm-models")) {
        return response({ success: true, data: { items: [{ _id: "model-primary", name: "Primary", provider: "openai" }] } });
      }
      if (url.startsWith("/api/mcp-servers")) {
        return response({ success: true, data: { items: [{ _id: "netutils", name: "Network utilities", enabled: true }] } });
      }
      if (url === "/api/dynamic-agents" && init?.method === "POST") {
        return response({ success: true, data: { _id: "agent-sre-starter" } }, 201);
      }
      if (url === "/api/chat/conversations" && init?.method === "POST") {
        return response({ success: true, data: { conversation: { _id: "conversation-setup" }, created: true } }, 201);
      }
      if (url === "/api/v1/chat/invoke" && init?.method === "POST") {
        return response({ content: "Starter agent is ready." });
      }
      return response({ error: "Not found" }, 404);
    }) as jest.Mock;

    const view = render(<SetupWizardDialog open onOpenChange={jest.fn()} />);

    expect(await screen.findByRole("heading", { name: "Welcome" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: /get started/i })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: /get started/i }));
    expect(await screen.findByRole("heading", { name: "Choose a model" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Use this AI & continue" }));
    expect(await screen.findByRole("heading", { name: "Choose an agent" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /add optional context/i }));
    expect(await screen.findByRole("heading", { name: "Add context" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /skip this step/i }));
    expect(await screen.findByRole("heading", { name: "Try your agent" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /create agent and run test/i }));

    expect(await screen.findByText("Your starter agent is working")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /open test chat/i })).toHaveAttribute("href", "/chat/conversation-setup");
    expect(global.fetch).toHaveBeenCalledWith(
      "/api/v1/chat/invoke",
      expect.objectContaining({ method: "POST" }),
    );
    const agentCall = (global.fetch as jest.Mock).mock.calls.find(([url, init]) => url === "/api/dynamic-agents" && init?.method === "POST");
    expect(JSON.parse(agentCall[1].body).allowed_tools).toEqual({});
    view.rerender(<SetupWizardDialog open={false} onOpenChange={jest.fn()} />);
    view.rerender(<SetupWizardDialog open restart onOpenChange={jest.fn()} />);
    await screen.findByRole("heading", { name: "Welcome" });
    await waitFor(() => expect(screen.getByRole("button", { name: /get started/i })).toBeEnabled());
    expect(screen.queryByText("Your starter agent is working")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /get started/i }));
    await screen.findByRole("heading", { name: "Choose a model" });
    fireEvent.click(screen.getByRole("button", { name: "Use this AI & continue" }));
    await screen.findByRole("heading", { name: "Choose an agent" });
    fireEvent.click(screen.getByRole("button", { name: /add optional context/i }));
    await screen.findByRole("heading", { name: "Add context" });
    fireEvent.click(screen.getByRole("button", { name: /skip this step/i }));
    await screen.findByRole("heading", { name: "Try your agent" });
    expect(screen.getByRole("button", { name: /create agent and run test/i })).toBeEnabled();

  });

  it("guides first-time users through credentials and remote MCP onboarding", async () => {
    render(<SetupWizardDialog open onOpenChange={jest.fn()} />);

    expect(await screen.findByRole("heading", { name: "Try your agent" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Add context" }));

    expect(await screen.findByText("Connect credentials")).toBeInTheDocument();
    expect(screen.getByText("Connected", { selector: "p" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Connect" })).toHaveAttribute(
      "href",
      "/api/credentials/oauth/notion/connect",
    );
    expect(screen.getByRole("link", { name: /Manage connected credentials/i })).toHaveAttribute(
      "href",
      "/credentials/connections",
    );
    fireEvent.click(screen.getByRole("button", { name: "Tools", exact: true }));
    expect(screen.getAllByRole("link", { name: /Add from catalog/i })).toHaveLength(2);
  });

  it("preselects every enabled MCP server while leaving disabled servers out", async () => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith("/api/mcp-servers")) {
        return response({ success: true, data: { items: [
          { _id: "netutils", name: "Network utilities", enabled: true },
          { _id: "github", name: "GitHub", enabled: true },
          { _id: "knowledge-base", name: "Knowledge Base", enabled: true },
          { _id: "disabled", name: "Disabled server", enabled: false },
        ] } });
      }
      return originalFetch(input, init);
    }) as jest.Mock;

    render(<SetupWizardDialog open onOpenChange={jest.fn()} />);

    expect(await screen.findByRole("heading", { name: "Try your agent" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Add context" }));
    fireEvent.click(screen.getByRole("button", { name: "Tools", exact: true }));

    expect(screen.getByRole("checkbox", { name: "Use Network utilities" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Use GitHub" })).toBeChecked();
    expect(screen.queryByRole("checkbox", { name: "Use Disabled server" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Knowledge", exact: true }));
    expect(screen.getByRole("checkbox", { name: "Use accessible knowledge bases" })).toBeChecked();
  });

  it("saves the selected step before minimizing and navigating to provider access", async () => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/admin/setup-wizard" && !init?.method) {
        return response({ ...setupPayload, data: { ...setupPayload.data, state: { ...setupPayload.data.state, status: "in_progress", current_step: 2 } } });
      }
      return originalFetch(input, init);
    }) as jest.Mock;
    const onOpenChange = jest.fn();
    render(<SetupWizardDialog open onOpenChange={onOpenChange} />);
    await screen.findByRole("heading", { name: "Choose a model" });
    fireEvent.click(screen.getAllByRole("link", { name: /Configure provider access/i })[0]);
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith("/api/admin/setup-wizard", expect.objectContaining({
      method: "PATCH",
      body: expect.stringContaining('"current_step":2'),
    })));
    expect(mockPush).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole("dialog")).toHaveClass("setup-minimizing"));
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/dynamic-agents?tab=model-providers"));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("keeps the draft open when saving a handoff fails", async () => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/admin/setup-wizard") {
        if (init?.method === "PATCH") return response({ error: "Could not save your place" }, 500);
        return response({ ...setupPayload, data: { ...setupPayload.data, state: { ...setupPayload.data.state, status: "in_progress", current_step: 4 } } });
      }
      return originalFetch(input, init);
    }) as jest.Mock;
    const onOpenChange = jest.fn();
    render(<SetupWizardDialog open onOpenChange={onOpenChange} />);
    await screen.findByRole("heading", { name: "Add context" });
    fireEvent.click(screen.getByRole("link", { name: /Manage connected credentials/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not save your place");
    expect(mockPush).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("keeps exited setup hidden after the gate remounts", async () => {
    global.fetch = jest.fn(() => response({ ...setupPayload, data: {
      ...setupPayload.data, state: { ...setupPayload.data.state, status: "dismissed", checklist_hidden: true },
    } })) as jest.Mock;
    const view = render(<SetupWizardGate />);
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: /resume setup|continue setup|setup checklist/i })).not.toBeInTheDocument();
    view.unmount();
    render(<SetupWizardGate />);
    await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /resume setup|continue setup|setup checklist/i })).not.toBeInTheDocument();
  });

  it("offers one-click resume after manually minimizing previously completed setup", async () => {
    const originalFetch = global.fetch;
    const saved = { ...setupPayload.data, state: { ...setupPayload.data.state,
      current_step: 2, checklist_hidden: true, selection: { model_id: "model-primary", recipe_id: "sre" },
    } };
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/admin/setup-wizard" && !init?.method) return response({ success: true, data: saved });
      return originalFetch(input, init);
    }) as jest.Mock;
    render(<SetupWizardGate />);
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "Resume setup", exact: true })).not.toBeInTheDocument();
    act(() => { window.dispatchEvent(new CustomEvent("caipe:setup-minimized", { detail: saved })); });
    const resume = await screen.findByRole("button", { name: "Resume setup", exact: true });
    expect(resume).toHaveTextContent("2/3");
    expect(resume).toHaveAccessibleDescription("2 of 3 basic tasks ready");
    expect(screen.getAllByRole("button")).toEqual([resume]);
    expect(screen.queryByText(/your place is saved/i)).not.toBeInTheDocument();
    fireEvent.click(resume);
    expect(await screen.findByRole("heading", { name: "Choose a model" })).toBeInTheDocument();
  });

  it("lets administrators hide and restart paused setup from settings", async () => {
    const originalFetch = global.fetch;
    const saved = { ...setupPayload.data, auto_start: true, state: { ...setupPayload.data.state, status: "in_progress", current_step: 2 } };
    let state = { ...saved.state, checklist_hidden: false };
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) !== "/api/admin/setup-wizard") return originalFetch(input, init);
      if (init?.method === "PATCH") {
        const action = JSON.parse(String(init.body)).action;
        if (action === "hide_checklist") state = { ...state, checklist_hidden: true };
        if (action === "reset") state = { ...state, current_step: 1, checklist_hidden: false };
        return response({ success: true, data: { state } });
      }
      return response({ success: true, data: { ...saved, state } });
    }) as jest.Mock;
    render(<><SetupWizardSettings /><SetupWizardGate /></>);
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Resume setup", exact: true })).toHaveLength(2));
    fireEvent.click(screen.getByText("Deployment details", { exact: false }));
    fireEvent.click(screen.getByRole("button", { name: "Hide setup reminder" }));
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Resume setup", exact: true })).toHaveLength(1));
    expect(screen.queryByRole("button", { name: "Hide setup reminder" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Restart platform setup" }));
    expect(await screen.findByRole("heading", { name: "Welcome" })).toBeInTheDocument();
    const resets = (global.fetch as jest.Mock).mock.calls.filter(([, init]) => init?.method === "PATCH" && JSON.parse(String(init.body)).action === "reset");
    expect(resets).toHaveLength(1);
  });

  it("links to Platform Health instead of duplicating diagnostics and remediation", async () => {
    const freshPayload = {
      ...setupPayload,
      data: {
        ...setupPayload.data,
        fresh_install: true,
        state: {
          ...setupPayload.data.state,
          status: "not_started",
          current_step: 1,
          completed_steps: [],
          skipped_steps: [],
        },
      },
    };
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/admin/setup-wizard" && init?.method === "PATCH") {
        return response({
          success: true,
          data: { state: { ...freshPayload.data.state, status: "in_progress" } },
        });
      }
      if (url === "/api/admin/setup-wizard") return response(freshPayload);
      if (url.startsWith("/api/platform/health")) {
        return response({
          status: "degraded",
          capabilities: [{
            id: "knowledge-bases",
            label: "Knowledge Bases",
            status: "degraded",
            detail: "Knowledge Bases health check is unreachable",
            required: false,
          }],
          probes: [
            { id: "rag-server", label: "RAG server", status: "down", detail: "RAG server is not reachable" },
            { id: "rebac-migrations", label: "RBAC Migrations", status: "warning", detail: "23 blocking migrations pending", remediation: { href: "/admin/security", label: "Migration Assistant" } },
          ],
        });
      }
      if (url.startsWith("/api/llm-models")) {
        return response({ success: true, data: { items: [{ _id: "model-primary", name: "Primary", provider: "openai" }] } });
      }
      if (url.startsWith("/api/mcp-servers")) {
        return response({ success: true, data: { items: [] } });
      }
      if (url === "/api/admin/rebac/migrations/apply-all" && init?.method === "POST") {
        return response({ success: true, data: { applied_count: 23, failed_count: 0, skipped_count: 0 } });
      }
      return response({ error: "Not found" }, 404);
    }) as jest.Mock;

    render(<SetupWizardDialog open onOpenChange={jest.fn()} />);

    expect(await screen.findByRole("link", { name: "Open Platform Health" })).toHaveAttribute("href", "/admin/operations/health");
    expect(screen.queryByText("Platform services")).not.toBeInTheDocument();
    expect(screen.queryByText("Readiness checks")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Auto-remediate" })).not.toBeInTheDocument();

  });
});
