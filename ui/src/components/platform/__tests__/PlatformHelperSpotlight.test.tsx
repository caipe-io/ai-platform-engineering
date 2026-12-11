import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { ApplicationNavigationProvider, useApplicationNavigation } from "@/components/layout/ApplicationNavigationContext";
import { MCP_SERVERS_TITLE_ID, RAG_COLLECTIONS_TITLE_ID } from "@/lib/product-tour-catalog";
import { useUnsavedChangesStore } from "@/store/unsaved-changes-store";
import { usePlatformHelperSpotlight } from "../PlatformHelperSpotlight";

const push = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));

const noop = () => undefined;

function Example({
  pathname = "/chat",
  id = "chat-agent-picker",
  onReveal = noop,
  children,
}: {
  pathname?: string;
  id?: string;
  onReveal?: () => void;
  children?: ReactNode;
}) {
  const { showTarget, spotlight } = usePlatformHelperSpotlight({ pathname, onReveal });
  return <>
    <button onClick={() => showTarget(id)}>Show me</button>
    <button data-tour="chat-agent-picker">Choose agent</button>
    {children}
    <dialog aria-label="Helper" />
    {spotlight}
  </>;
}

function MobileNavigation({ schedulesEnabled }: { schedulesEnabled: boolean }) {
  const { mobileNavigationOpen } = useApplicationNavigation()!;
  return <>
    <button data-tour="application-navigation-menu">Navigation</button>
    {schedulesEnabled && <nav hidden><a data-tour="schedules" href="/schedules">Schedules</a></nav>}
    {mobileNavigationOpen && <nav aria-label="Application navigation">
      {schedulesEnabled && <a data-tour="schedules" href="/schedules">Schedules</a>}
    </nav>}
  </>;
}

const hit = jest.fn<Element | null, [number, number]>();

beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(50, 50, 100, 38));
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: hit });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: jest.fn() });
  hit.mockReset();
  push.mockReset();
  window.history.replaceState(null, "", "/chat");
  useUnsavedChangesStore.setState({ hasUnsavedChanges: false, pendingNavigationHref: null });
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

function advance(ms = 120) {
  act(() => jest.advanceTimersByTime(ms));
}

it("highlights and focuses the registered control only after an explicit click", () => {
  render(<Example />);
  const control = screen.getByRole("button", { name: "Choose agent" });
  const clicked = jest.fn();
  control.addEventListener("click", clicked);
  hit.mockReturnValue(control);

  expect(screen.queryByTestId("platform-helper-spotlight")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Show me" }));
  advance();

  expect(screen.getByTestId("platform-helper-spotlight")).toHaveClass("pointer-events-none");
  expect(screen.getByRole("status")).toHaveTextContent("Highlighted Choose agent.");
  expect(control).toHaveFocus();
  expect(clicked).not.toHaveBeenCalled();
  expect(push).not.toHaveBeenCalled();

  advance(6_200);
  expect(screen.queryByTestId("platform-helper-spotlight")).not.toBeInTheDocument();
});

it("waits for the existing discard dialog and drops guidance when navigation is canceled", () => {
  useUnsavedChangesStore.getState().setUnsaved(true);
  render(<Example id="platform-default-model" />);
  fireEvent.click(screen.getByRole("button", { name: "Show me" }));

  expect(useUnsavedChangesStore.getState().pendingNavigationHref).toBe("/admin/configuration/defaults");
  expect(push).not.toHaveBeenCalled();
  advance(12_000);
  expect(screen.getByRole("status")).toBeEmptyDOMElement();

  act(() => useUnsavedChangesStore.getState().cancelNavigation());
  advance();
  expect(screen.queryByTestId("platform-helper-spotlight")).not.toBeInTheDocument();
  expect(screen.getByRole("status")).toBeEmptyDOMElement();
});

it("uses a fixed route and waits for an enabled, rendered control", () => {
  render(<Example id="platform-default-model" />);
  fireEvent.click(screen.getByRole("button", { name: "Show me" }));
  expect(push).toHaveBeenCalledWith("/admin/configuration/defaults");

  const disabledControl = document.createElement("button");
  disabledControl.id = "platform-llm";
  disabledControl.disabled = true;
  document.body.append(disabledControl);
  try {
    hit.mockReturnValue(disabledControl);
    window.history.replaceState(null, "", "/admin/configuration/defaults");
    advance();
    expect(screen.queryByTestId("platform-helper-spotlight")).not.toBeInTheDocument();

    disabledControl.disabled = false;
    advance();
    expect(screen.getByRole("status")).toHaveTextContent("Highlighted Platform LLM.");
    expect(disabledControl).toHaveFocus();
  } finally {
    disabledControl.remove();
  }
});

it("highlights the Schedules link in the desktop navigation without leaving the page", () => {
  render(<Example id="schedules"><a data-tour="schedules" href="/schedules">Schedules</a></Example>);
  const schedules = screen.getByRole("link", { name: "Schedules" });
  hit.mockReturnValue(schedules);
  fireEvent.click(screen.getByRole("button", { name: "Show me" }));
  advance();
  expect(screen.getByRole("status")).toHaveTextContent("Highlighted Schedules.");
  expect(schedules).toHaveFocus();
  expect(push).not.toHaveBeenCalled();
});

it.each([
  ["/dynamic-agents?tab=agents", "/dynamic-agents?tab=mcp-servers", "mcp-servers", MCP_SERVERS_TITLE_ID, "MCP Servers"],
  ["/knowledge-bases/search", "/knowledge-bases/collections", "rag-collections", RAG_COLLECTIONS_TITLE_ID, "Collections"],
])("navigates from %s to %s and highlights the destination heading", (origin, destination, id, titleId, title) => {
  window.history.replaceState(null, "", origin);
  const { rerender } = render(<Example pathname={window.location.pathname} id={id} />);
  fireEvent.click(screen.getByRole("button", { name: "Show me" }));
  expect(push).toHaveBeenCalledWith(destination);

  window.history.replaceState(null, "", destination);
  rerender(<Example pathname={window.location.pathname} id={id}>
    <h1 id={titleId}>{title}</h1>
  </Example>);
  hit.mockReturnValue(screen.getByRole("heading", { name: title }));
  advance();
  expect(screen.getByRole("status")).toHaveTextContent(`Highlighted ${title}.`);
});

it("opens the mobile navigation to reveal Schedules when the link is available", () => {
  render(
    <ApplicationNavigationProvider>
      <Example id="schedules"><MobileNavigation schedulesEnabled /></Example>
    </ApplicationNavigationProvider>,
  );
  expect(screen.queryByRole("link", { name: "Schedules" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Show me" }));
  advance();
  const schedules = screen.getByRole("link", { name: "Schedules" });
  hit.mockReturnValue(schedules);
  advance();
  expect(schedules).toHaveFocus();
  expect(screen.getByRole("status")).toHaveTextContent("Highlighted Schedules.");
  expect(push).not.toHaveBeenCalled();
});

it("keeps the mobile navigation closed and reports unavailable when Schedules is gated", () => {
  render(
    <ApplicationNavigationProvider>
      <Example id="schedules"><MobileNavigation schedulesEnabled={false} /></Example>
    </ApplicationNavigationProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Show me" }));
  advance(5_200);
  expect(screen.getByRole("status")).toHaveTextContent("Schedules is unavailable on this page.");
  expect(screen.queryByRole("navigation", { name: "Application navigation" })).not.toBeInTheDocument();
  expect(screen.queryByTestId("platform-helper-spotlight")).not.toBeInTheDocument();
  expect(push).not.toHaveBeenCalled();
});

it("reports an unavailable control when the destination redirects", () => {
  render(<Example id="platform-default-model" />);
  fireEvent.click(screen.getByRole("button", { name: "Show me" }));
  window.history.replaceState(null, "", "/admin/people/users");
  advance();

  expect(screen.getByRole("status")).toHaveTextContent("Platform LLM is unavailable on this page.");
  expect(screen.queryByTestId("platform-helper-spotlight")).not.toBeInTheDocument();
});

it("keeps the Helper open even when it covers the target", () => {
  const onReveal = jest.fn();
  const { container } = render(<Example onReveal={onReveal} />);
  const dialog = container.querySelector("dialog")!;
  dialog.open = true;
  hit.mockReturnValue(dialog);
  const control = screen.getByRole("button", { name: "Choose agent" });

  fireEvent.click(screen.getByRole("button", { name: "Show me" }));
  advance();
  expect(onReveal).toHaveBeenCalledTimes(1);
  expect(dialog.open).toBe(true);
  expect(screen.queryByTestId("platform-helper-spotlight")).not.toBeInTheDocument();

  hit.mockReturnValue(control);
  advance();
  expect(screen.getByRole("status")).toHaveTextContent("Highlighted Choose agent.");
  expect(dialog.open).toBe(true);
});

it("ignores unregistered target strings", () => {
  const onReveal = jest.fn();
  render(<Example id="https://example.test/path" onReveal={onReveal} />);
  fireEvent.click(screen.getByRole("button", { name: "Show me" }));
  advance();

  expect(onReveal).not.toHaveBeenCalled();
  expect(push).not.toHaveBeenCalled();
  expect(screen.getByRole("status")).toBeEmptyDOMElement();
});
