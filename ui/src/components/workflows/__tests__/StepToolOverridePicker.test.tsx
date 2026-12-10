import { act, fireEvent, render, screen } from "@testing-library/react";

import { StepToolOverridePicker } from "../StepToolOverridePicker";

const initialFetch = globalThis.fetch;
const overrides = { allowed_tools: { "example-alpha": ["read_record"] } };

function response(body: unknown, ok = true) {
  return { ok, json: async () => body } as Response;
}

function agentConfig(server: string) {
  return response({ success: true, data: { allowed_tools: { [server]: ["read_record"] } } });
}

function pendingResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((complete) => { resolve = complete; });
  return { promise, resolve };
}

afterEach(() => {
  globalThis.fetch = initialFetch;
});

describe("StepToolOverridePicker", () => {
  it("hides the previous agent's tools, preserves overrides on failure, and retries the selected agent", async () => {
    const failedRequest = pendingResponse();
    const nextAgent = jest.fn()
      .mockReturnValueOnce(failedRequest.promise)
      .mockResolvedValueOnce(agentConfig("example-beta"));
    const fetchMock = jest.fn(async (url: string) => {
      if (url.endsWith("/builtin-tools")) return response({ data: { tools: [] } });
      if (url.endsWith("/primary")) return agentConfig("example-alpha");
      if (url.endsWith("/secondary")) return nextAgent();
      throw new Error(`Unexpected request: ${url}`);
    });
    globalThis.fetch = fetchMock;
    const onChange = jest.fn();
    const picker = (agentId: string) => (
      <StepToolOverridePicker
        agentId={agentId}
        configOverride={overrides}
        onConfigOverrideChange={onChange}
      />
    );
    const { rerender } = render(picker("primary"));
    fireEvent.click(screen.getByRole("button", { name: /Restrict Tool Access/ }));
    expect(await screen.findByRole("button", { name: "example-alpha" })).toBeVisible();

    rerender(picker("secondary"));
    expect(screen.getByRole("status")).toHaveTextContent("Loading agent config");
    expect(screen.queryByRole("button", { name: "example-alpha" })).not.toBeInTheDocument();

    await act(async () => failedRequest.resolve(response({ success: false }, false)));
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t load tool settings");
    expect(screen.queryByRole("button", { name: "example-alpha" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Restrict for this step" })).not.toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: "example-beta" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "example-alpha" })).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("saved override references unavailable server");
    expect(nextAgent).toHaveBeenCalledTimes(2);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("shows a retry after an initial network failure", async () => {
    globalThis.fetch = jest.fn(async (url: string) => {
      if (url.endsWith("/builtin-tools")) return response({ data: { tools: [] } });
      throw new TypeError("Network error");
    });
    render(
      <StepToolOverridePicker
        agentId="primary"
        configOverride={null}
        onConfigOverrideChange={jest.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Restrict Tool Access/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t load tool settings");
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
  });

  it("cancels stale requests and ignores a late response for a previous agent", async () => {
    const lateResponse = pendingResponse();
    const fetchMock = jest.fn(async (url: string) => {
      if (url.endsWith("/builtin-tools")) return response({ data: { tools: [] } });
      if (url.endsWith("/primary")) return lateResponse.promise;
      if (url.endsWith("/secondary")) return agentConfig("example-beta");
      throw new Error(`Unexpected request: ${url}`);
    });
    globalThis.fetch = fetchMock;
    const onChange = jest.fn();
    const picker = (agentId: string) => (
      <StepToolOverridePicker
        agentId={agentId}
        configOverride={overrides}
        onConfigOverrideChange={onChange}
      />
    );
    const { rerender } = render(picker("primary"));
    fireEvent.click(screen.getByRole("button", { name: /Restrict Tool Access/ }));
    rerender(picker("secondary"));

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/dynamic-agents/agents/primary",
      { signal: expect.objectContaining({ aborted: true }) },
    );
    expect(await screen.findByRole("button", { name: "example-beta" })).toBeVisible();
    await act(async () => lateResponse.resolve(agentConfig("example-alpha")));
    expect(screen.getByRole("button", { name: "example-beta" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "example-alpha" })).not.toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  });
});
