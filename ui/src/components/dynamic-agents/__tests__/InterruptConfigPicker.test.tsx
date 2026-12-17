import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { StrictMode } from "react";

import { InterruptConfigPicker } from "../InterruptConfigPicker";

const response = (tools: string[], success = true) => ({
  ok: true,
  json: async () => ({
    success: true,
    data: { success, tools: tools.map((name) => ({ name })) },
  }),
} as Response);

const errorMessage = "Could not discover tools for primary.";

function setup() {
  const onChange = jest.fn();
  render(
    <StrictMode>
      <InterruptConfigPicker
        allowedTools={{ primary: true, secondary: [] }}
        value={{ primary: { lookup: { allowed_decisions: ["reject"] } }, secondary: { "*": true } }}
        onChange={onChange}
      />
    </StrictMode>,
  );
  const [primary, secondary] = screen.getAllByRole("combobox", { name: "Interrupt namespace" })
    .map((trigger) => within(trigger.closest("div.border.rounded-md") as HTMLElement));
  return { onChange, primary, secondary };
}

beforeEach(() => {
  jest.mocked(fetch).mockReset().mockResolvedValue(response([]));
});

it.each([
  ["a rejected request", () => Promise.reject(new Error("Unavailable"))],
  ["an unreadable response", async () => ({ ok: true, json: async () => { throw new SyntaxError("Invalid JSON"); } } as Response)],
  ["an HTTP error", async () => ({ ...response([]), ok: false })],
  ["an unsuccessful API envelope", async () => ({ ok: true, json: async () => ({ success: false }) } as Response)],
  ["an unsuccessful server result with an empty tool list", async () => response([], false)],
] as const)("offers retry for the affected server after %s", async (_label, fail) => {
  jest.mocked(fetch).mockImplementationOnce(fail);
  const { primary, secondary } = setup();
  expect(await primary.findByRole("alert")).toHaveTextContent(errorMessage);
  expect(primary.getByRole("button", { name: "Retry discovery for primary" })).toBeEnabled();
  expect(secondary.queryByRole("alert")).not.toBeInTheDocument();
  expect(primary.getByRole("combobox", { name: "Interrupt tool" })).toHaveTextContent("lookup");
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenCalledWith("/api/mcp-servers/probe?id=primary&list_only=true", { method: "POST" });
});

it("preserves the rule while retrying and offers the newly discovered tools", async () => {
  jest.mocked(fetch).mockResolvedValueOnce(response([], false));
  const { primary, onChange } = setup();
  fireEvent.click(primary.getByTitle("Configure allowed decisions"));
  const retry = await primary.findByRole("button", { name: "Retry discovery for primary" });
  jest.mocked(fetch).mockResolvedValueOnce(response([], false));
  await act(async () => { fireEvent.click(retry); });
  expect(retry).toBeEnabled();

  let resolve!: (result: Response) => void;
  jest.mocked(fetch).mockImplementationOnce(() => new Promise<Response>((done) => { resolve = done; }));
  fireEvent.click(retry);
  expect(retry).toBeDisabled();
  expect(primary.getByRole("checkbox", { name: "reject" })).toBeChecked();
  expect(primary.getByRole("combobox", { name: "Interrupt tool" })).toHaveTextContent("lookup");
  await act(async () => { resolve(response(["lookup", "inspect"])); });

  expect(primary.queryByRole("alert")).not.toBeInTheDocument();
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.click(primary.getByRole("combobox", { name: "Interrupt tool" }));
  fireEvent.click(screen.getByRole("option", { name: "inspect" }));
  expect(onChange).toHaveBeenCalledWith({
    primary: { inspect: { allowed_decisions: ["reject"] } },
    secondary: { "*": true },
  });
});

it.each([false, true])("keeps a successful empty catalog distinct from failure (retry: %s)", async (retry) => {
  if (retry) jest.mocked(fetch).mockResolvedValueOnce(response([], false));
  const { primary, onChange } = setup();
  if (retry) {
    const button = await primary.findByRole("button", { name: "Retry discovery for primary" });
    await act(async () => { fireEvent.click(button); });
  }
  fireEvent.click(await primary.findByRole("combobox", { name: "Interrupt tool" }));
  expect(screen.getAllByRole("option").map((option) => option.textContent).sort()).toEqual(["All tools", "lookup"]);
  expect(primary.queryByRole("alert")).not.toBeInTheDocument();
  expect(onChange).not.toHaveBeenCalled();
});
