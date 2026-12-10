import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { RemoteMCPCatalogDialog } from "../RemoteMCPCatalogDialog";

const jsonResponse = (body: unknown, ok = true) =>
  Promise.resolve({ ok, json: () => Promise.resolve(body) } as Response);

function renderDialog() {
  const onSelect = jest.fn();
  const onSelectCustom = jest.fn();
  render(
    <RemoteMCPCatalogDialog
      open
      onOpenChange={jest.fn()}
      onSelect={onSelect}
      onSelectCustom={onSelectCustom}
    />,
  );
  return { onSelect, onSelectCustom };
}

describe("RemoteMCPCatalogDialog catalog settings", () => {
  const fetchMock = jest.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  it("shows a load error and keeps the custom action when the settings request fails", async () => {
    fetchMock.mockImplementation(() => Promise.reject(new Error("network down")));
    const { onSelectCustom } = renderDialog();

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load the MCP catalog");
    expect(screen.getByRole("button", { name: /Retry/ })).toBeInTheDocument();
    expect(screen.queryByText("Amplitude")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Custom/ }));
    expect(onSelectCustom).toHaveBeenCalledTimes(1);
  });

  it("treats an error status like a failed request", async () => {
    fetchMock.mockImplementation(() => jsonResponse({ success: false, error: "boom" }, false));
    renderDialog();

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByText("Amplitude")).not.toBeInTheDocument();
  });

  it("loads the configured providers after a successful retry", async () => {
    fetchMock
      .mockImplementationOnce(() => Promise.reject(new Error("network down")))
      .mockImplementationOnce(() =>
        jsonResponse({
          success: true,
          data: {
            remote_mcp_catalog: {
              enabled_providers: ["figma"],
              custom_entries: [
                {
                  id: "internal",
                  name: "Internal Tools",
                  description: "Company MCP server",
                  endpoint: "https://mcp.internal.example/mcp",
                  provider_key: "internal",
                },
              ],
            },
          },
        }),
      );
    renderDialog();

    fireEvent.click(await screen.findByRole("button", { name: /Retry/ }));

    expect(await screen.findByText("Figma")).toBeInTheDocument();
    expect(screen.getByText("Internal Tools")).toBeInTheDocument();
    expect(screen.queryByText("Amplitude")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps the custom action available while a retry is pending", async () => {
    fetchMock
      .mockImplementationOnce(() => Promise.reject(new Error("network down")))
      .mockImplementationOnce(() => new Promise<Response>(() => {}));
    const { onSelectCustom } = renderDialog();

    fireEvent.click(await screen.findByRole("button", { name: /Retry/ }));

    expect(await screen.findByRole("status")).toHaveTextContent("Loading MCP catalog");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole("button", { name: /Custom/ }));
    expect(onSelectCustom).toHaveBeenCalledTimes(1);
  });

  it("shows the default providers when a successful response has no catalog settings", async () => {
    fetchMock.mockImplementation(() => jsonResponse({ success: true, data: {} }));
    renderDialog();

    await waitFor(() => expect(screen.getByText("Amplitude")).toBeInTheDocument());
    expect(screen.getByText("Figma")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
