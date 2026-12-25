import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mockToast = jest.fn();
jest.mock("@/components/ui/toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));

import { RemoteAgentRegistry } from "../RemoteAgentRegistry";

function jsonResponse(data: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => ({ success: true, data }),
  };
}

describe("RemoteAgentRegistry", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("explains the discovery limit and counts only unique trimmed URLs", async () => {
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/discovery")) {
        return jsonResponse(init?.method === "POST" ? { items: [] } : { namespaces: [] });
      }
      if (String(input).includes("available-subagents")) return jsonResponse({ agents: [] });
      return jsonResponse({ items: [], can_manage_registry: true });
    });
    global.fetch = fetchMock;
    render(<RemoteAgentRegistry />);
    await screen.findByText("No A2A or configured ACP agents are available.");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Connect existing agent", exact: true }));
    });

    const field = screen.getByRole("textbox", { name: "Agent URLs or Agent Card URLs" });
    const discover = screen.getByRole("button", { name: "Discover", exact: true });
    const urls = Array.from({ length: 8 }, (_, index) => `https://agent-${index + 1}.example.test`);
    const message = "Remove URLs until 8 or fewer unique URLs remain to enable Discover.";
    expect(discover).toBeDisabled();
    expect(screen.queryByText(message)).not.toBeInTheDocument();

    fireEvent.change(field, { target: { value: urls.join("\n") } });
    expect(discover).toBeEnabled();
    expect(screen.queryByText(message)).not.toBeInTheDocument();

    fireEvent.change(field, { target: { value: [...urls, "https://agent-9.example.test"].join("\n") } });
    expect(discover).toBeDisabled();
    expect(screen.getByText(message)).toBeVisible();
    expect(field).toBeInvalid();
    expect(field).toHaveAccessibleDescription(expect.stringContaining(message));

    fireEvent.change(field, { target: { value: [...urls, "", `  ${urls[0]}  `, urls[1]].join("\n") } });
    expect(discover).toBeEnabled();
    expect(screen.queryByText(message)).not.toBeInTheDocument();
    expect(field).toBeValid();
    expect(field).not.toHaveAccessibleDescription();
    fireEvent.click(discover);
    await screen.findByText("No discoverable agents found.");
    expect(fetchMock).toHaveBeenCalledWith("/api/remote-agents/discovery", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ source: "urls", urls }),
    }));
  });

  it("registers a remote agent without submitting its parent form", async () => {
    const onParentSubmit = jest.fn((event: React.FormEvent) => event.preventDefault());
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === "/api/dynamic-agents/available-subagents?create=true") return jsonResponse({ agents: [] });
      if (url === "/api/remote-agents/discovery") return jsonResponse({ namespaces: [] });
      if (url === "/api/remote-agents") {
        if (init?.method === "POST") {
          return jsonResponse({
            _id: "remote-example-agent",
            name: "Example Agent",
            description: "Network diagnostics.",
            endpoint: "https://agent.example.test/",
            timeout_seconds: 120,
            enabled: true,
          }, 201);
        }
        return jsonResponse({ items: [], can_manage_registry: true });
      }
      if (url === "/api/remote-agents/probe") {
        return jsonResponse({
          name: "Example Agent",
          description: "Network diagnostics.",
          protocol_version: "1.0",
          protocol_bindings: ["JSONRPC"],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    global.fetch = fetchMock;

    const { container } = render(
      <form onSubmit={onParentSubmit}>
        <RemoteAgentRegistry />
      </form>,
    );

    await screen.findByText("No A2A or configured ACP agents are available.");
    expect(container.querySelectorAll("form")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Connect existing agent", exact: true }));
    fireEvent.click(screen.getByRole("button", { name: "Enter connection details manually", exact: true }));

    fireEvent.change(screen.getByLabelText("Agent URL"), {
      target: { value: "https://agent.example.test/" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Discover Agent Card" }));

    expect(await screen.findByDisplayValue("Example Agent")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Advanced settings", { selector: "summary" }));
    expect(screen.getByRole("checkbox", { name: "Stream responses" })).not.toBeChecked();
    fireEvent.click(screen.getByRole("checkbox", { name: "Stream responses" }));
    fireEvent.change(screen.getByLabelText("Framework"), { target: { value: "google_adk" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect agent" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/remote-agents",
        expect.objectContaining({ method: "POST" }),
      );
    });
    const posted = fetchMock.mock.calls.find(([, init]) => init?.method === "POST" && JSON.parse(init.body as string).streaming === true);
    expect(posted).toBeDefined();
    expect(JSON.parse(posted![1]!.body as string).framework).toBe("google_adk");
    expect(onParentSubmit).not.toHaveBeenCalled();
  });
  it.each(["secret_ref", "provider_connection"])("saves the selected %s authentication reference", async (kind) => {
    const onParentSubmit = jest.fn((event: React.FormEvent) => event.preventDefault());
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === "/api/dynamic-agents/available-subagents?create=true") return jsonResponse({ agents: [] });
      if (url === "/api/credentials/secrets") return jsonResponse([{ id: "secret-example", name: "Example secret" }]);
      if (url === "/api/credentials/oauth-connectors") return jsonResponse([{ provider: "example", name: "Example provider" }]);
      if (url === "/api/remote-agents/probe") return jsonResponse({ name: "Example Agent", description: "Example" });
      if (url === "/api/remote-agents/discovery") return jsonResponse({ namespaces: [] });
      if (url === "/api/remote-agents") {
        if (init?.method === "POST") return jsonResponse({ _id: "remote-example", ...JSON.parse(init.body as string) });
        return jsonResponse({ items: [], can_manage_registry: true });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    global.fetch = fetchMock;
    render(<form onSubmit={onParentSubmit}><RemoteAgentRegistry /></form>);
    await screen.findByText("No A2A or configured ACP agents are available.");
    fireEvent.click(screen.getByRole("button", { name: "Connect existing agent", exact: true }));
    fireEvent.click(screen.getByRole("button", { name: "Enter connection details manually", exact: true }));
    fireEvent.change(screen.getByLabelText("Credential source"), { target: { value: kind } });
    fireEvent.change(screen.getByLabelText("Header name"), { target: { value: "X-Agent-Token" } });
    if (kind === "secret_ref") {
      fireEvent.click(screen.getByRole("combobox", { name: "Saved secret" }));
      fireEvent.click(await screen.findByRole("option", { name: "Example secret" }));
    } else {
      await screen.findByRole("option", { name: "Example provider" });
      fireEvent.change(screen.getByRole("combobox", { name: "Connected provider" }), { target: { value: "example" } });
    }
    fireEvent.change(screen.getByLabelText("Agent URL"), { target: { value: "https://agent.example.test/" } });
    fireEvent.click(screen.getByRole("button", { name: "Discover Agent Card" }));
    await screen.findByDisplayValue("Example Agent");
    fireEvent.click(screen.getByRole("button", { name: "Connect agent" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/remote-agents", expect.objectContaining({ method: "POST" })));
    const source = { kind, target: "header", name: "X-Agent-Token", ...(kind === "secret_ref" ? { secret_ref: "secret-example" } : { provider: "example" }) };
    for (const [, init] of fetchMock.mock.calls) {
      if (init?.method === "POST") expect(JSON.parse(init.body as string).credential_source).toEqual(source);
    }
    expect(onParentSubmit).not.toHaveBeenCalled();
  });

  it.each(["POST", "PUT"])("ignores repeated Enter presses while a %s request is pending", async (method) => {
    let finish!: (value: unknown) => void;
    const pending = new Promise((resolve) => { finish = resolve; });
    const item = { _id: "remote-example", name: "Example Agent", endpoint: "https://agent.example.test", timeout_seconds: 120 };
    const fetchMock = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (_input.toString().includes("available-subagents")) return jsonResponse({ agents: [] });
      if (init?.method === method) return pending;
      return jsonResponse({ items: method === "PUT" ? [item] : [], can_manage_registry: true });
    });
    global.fetch = fetchMock as typeof fetch;
    render(<RemoteAgentRegistry />);
    let input: HTMLElement;
    if (method === "PUT") {
      fireEvent.click(await screen.findByRole("button", { name: "Edit Example Agent" }));
      input = screen.getAllByLabelText("Name")[0];
    } else {
      await screen.findByText("No A2A or configured ACP agents are available.");
      fireEvent.click(screen.getByRole("button", { name: "Connect existing agent", exact: true }));
    fireEvent.click(screen.getByRole("button", { name: "Enter connection details manually", exact: true }));
      input = screen.getByLabelText("Name");
      fireEvent.change(input, { target: { value: item.name } });
      fireEvent.change(screen.getByLabelText("Agent URL"), { target: { value: item.endpoint } });
    }
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === method)).toHaveLength(1);
    finish(jsonResponse(item));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(method === "PUT" ? "Remote A2A agent updated" : "Remote A2A agent added", "success"));
  });

  it("can switch an empty credential header to public authentication and save", async () => {
    const fetcher = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).includes("available-subagents")) return jsonResponse({ agents: [] });
      if (String(url).endsWith("/discovery")) return jsonResponse({ namespaces: [] });
      if (init?.method === "POST") return jsonResponse({ _id: "public-agent", ...JSON.parse(init.body as string) });
      return jsonResponse({ items: [], can_manage_registry: true });
    });
    global.fetch = fetcher;
    render(<RemoteAgentRegistry />);
    await screen.findByText("No A2A or configured ACP agents are available.");
    fireEvent.click(screen.getByRole("button", { name: "Connect existing agent", exact: true }));
    fireEvent.click(screen.getByRole("button", { name: "Enter connection details manually", exact: true }));
    fireEvent.change(screen.getByLabelText("Credential source"), { target: { value: "caller_token" } });
    fireEvent.change(screen.getByLabelText("Header name"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Credential source"), { target: { value: "none" } });
    expect(screen.getByLabelText("Header name")).toHaveValue("Authorization");
    expect(screen.getByLabelText("Header name")).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Public agent" } });
    fireEvent.change(screen.getByLabelText("Agent URL"), { target: { value: "https://agent.example.test" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect agent" }));
    await waitFor(() => expect(fetcher.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true));
    const posted = fetcher.mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(JSON.parse(posted[1]!.body as string).credential_source).toEqual({ kind: "none", target: "header", name: "Authorization" });
  });

  it.each(["delete", "refresh"])("serializes registry reads and mutations when %s starts first", async first => {
    const item = { _id: "race-agent", name: "Race agent", endpoint: "https://agent.example.test", timeout_seconds: 120 };
    let finish!: (value: unknown) => void;
    const pending = new Promise(resolve => { finish = resolve; });
    let reads = 0;
    const fetcher = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).includes("available-subagents")) return jsonResponse({ agents: [] });
      if (String(url).endsWith("/discovery")) return jsonResponse({ namespaces: [] });
      if (init?.method === "DELETE") return first === "delete" ? pending : jsonResponse({});
      reads += 1;
      return reads === 2 && first === "refresh" ? pending : jsonResponse({ items: [item], can_manage_registry: true });
    });
    global.fetch = fetcher as typeof fetch;
    jest.spyOn(window, "confirm").mockReturnValue(true);
    const onRegistryChange = jest.fn();
    render(<RemoteAgentRegistry onRegistryChange={onRegistryChange} />);
    await screen.findByText("Race agent");
    const refresh = screen.getByRole("button", { name: "Refresh agents" });
    await waitFor(() => expect(refresh).toBeEnabled());
    if (first === "delete") {
      fireEvent.click(screen.getByRole("button", { name: "Details for Race agent" }));
      fireEvent.click(screen.getByRole("button", { name: "Remove agent" }));
      expect(refresh).toBeDisabled();
      fireEvent.click(refresh);
      expect(reads).toBe(1);
      await act(async () => { finish(jsonResponse({})); });
    } else {
      fireEvent.click(screen.getByRole("button", { name: "Connect existing agent", exact: true }));
    fireEvent.click(screen.getByRole("button", { name: "Enter connection details manually", exact: true }));
      fireEvent.change(screen.getByLabelText("Name"), { target: { value: "New agent" } });
      fireEvent.change(screen.getByLabelText("Agent URL"), { target: { value: "https://new.example.test" } });
      fireEvent.click(refresh);
      expect(screen.queryByRole("button", { name: "Remove Race agent" })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Connect agent" })).toBeDisabled();
      fireEvent.keyDown(screen.getByLabelText("Name"), { key: "Enter" });
      expect(fetcher.mock.calls.some(([, init]) => init?.method === "POST" || init?.method === "DELETE")).toBe(false);
      await act(async () => { finish(jsonResponse({ items: [item], can_manage_registry: true })); });
      fireEvent.click(screen.getByRole("button", { name: "Close", exact: true }));
      fireEvent.click(await screen.findByRole("button", { name: "Details for Race agent" }));
      fireEvent.click(screen.getByRole("button", { name: "Remove agent" }));
    }
    await waitFor(() => expect(screen.queryByText("Race agent")).not.toBeInTheDocument());
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(1);
    expect(onRegistryChange).toHaveBeenCalledTimes(1);
  });


  it.each(["endpoint", "credential", "header"])("clears an edited Agent Card preview when the %s changes", async field => {
    const item = { _id: "example-agent", name: "Example agent", endpoint: "https://first.example.test", timeout_seconds: 120 };
    const fetcher = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).includes("available-subagents")) return jsonResponse({ agents: [] });
      if (String(url).endsWith("/probe")) return jsonResponse({ agent_card: { skills: [{ name: "Original skill" }] } });
      if (init?.method === "PUT") return jsonResponse({ ...item, ...JSON.parse(init.body as string) });
      return jsonResponse({ items: [item], can_manage_registry: true });
    });
    global.fetch = fetcher;
    render(<RemoteAgentRegistry />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit Example agent" }));
    fireEvent.click(screen.getByRole("button", { name: "Test connection", exact: true }));
    expect(await screen.findByText("Original skill")).toBeInTheDocument();
    if (field === "endpoint") fireEvent.change(screen.getByLabelText("Agent URL"), { target: { value: "https://second.example.test" } });
    else if (field === "credential") fireEvent.change(screen.getByLabelText("Credential source"), { target: { value: "none" } });
    else fireEvent.change(screen.getByLabelText("Header name"), { target: { value: "X-Agent-Token" } });
    expect(screen.queryByText("Original skill")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
    await waitFor(() => expect(fetcher.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1));
  });

  it("describes a legacy connection with the same caller-identity fallback used for its probe", async () => {
    const item = { _id: "legacy", name: "Legacy agent", endpoint: "https://agent.example.test", timeout_seconds: 120 };
    const fetcher = jest.fn(async (url: RequestInfo | URL) => {
      if (String(url).includes("available-subagents")) return jsonResponse({ agents: [] });
      if (String(url).endsWith("/probe")) return jsonResponse({ agent_card: {} });
      return jsonResponse({ items: [item], can_manage_registry: true });
    });
    global.fetch = fetcher;
    render(<RemoteAgentRegistry />);
    fireEvent.click(await screen.findByRole("button", { name: "Details for Legacy agent" }));
    expect(screen.getByText("Your user identity")).toBeInTheDocument();
    expect(screen.queryByText("Public agent")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Read Agent Card" }));
    await screen.findByRole("status");
    expect(fetcher).toHaveBeenCalledWith("/api/remote-agents/probe", expect.objectContaining({ body: JSON.stringify({ endpoint: item.endpoint, credential_source: { kind: "caller_token", target: "header", name: "Authorization" } }) }));
  });

});
