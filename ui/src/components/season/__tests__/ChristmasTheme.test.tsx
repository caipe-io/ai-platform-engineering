import { act, fireEvent, render, screen } from "@testing-library/react";
import { ChristmasHat, ChristmasLights, ChristmasSnow, ChristmasSwitch, ChristmasTheme } from "../ChristmasTheme";

function shell(pathname = "/workspace", route = "/workspace") {
  return (
    <ChristmasTheme pathname={pathname} route={route}>
      <header><ChristmasLights /><ChristmasSwitch /></header>
      <ChristmasHat><span>Brand</span></ChristmasHat>
      <ChristmasSnow />
    </ChristmasTheme>
  );
}

beforeEach(() => {
  localStorage.clear();
  jest.useFakeTimers().setSystemTime(new Date(2026, 11, 15));
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it("requires opt-in even in December and remembers both choices across reloads", () => {
  const { container, unmount } = render(shell());
  const toggle = screen.getByRole("button", { name: "Christmas" });
  expect(toggle).toHaveAttribute("aria-pressed", "false");
  expect(container.querySelector("header > [aria-hidden], .christmas-snowflake")).toBeNull();
  expect(screen.getByText("Brand").nextElementSibling).toBeNull();

  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-pressed", "true");
  expect(container.querySelector("header > [aria-hidden]")).toBeInTheDocument();
  expect(screen.getByText("Brand").nextElementSibling).toHaveAttribute("aria-hidden", "true");
  expect(container.querySelector(".christmas-snowflake")).toBeInTheDocument();
  unmount();

  const reloaded = render(shell());
  expect(screen.getByRole("button")).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(screen.getByRole("button"));
  expect(reloaded.container.querySelector("header > [aria-hidden], .christmas-snowflake")).toBeNull();
  expect(screen.getByText("Brand").nextElementSibling).toBeNull();
  reloaded.unmount();
  render(shell());
  expect(screen.getByRole("button")).toHaveAttribute("aria-pressed", "false");
});

it("defaults off outside December and syncs overrides and resets from other tabs", () => {
  jest.setSystemTime(new Date(2026, 5, 15));
  const { container } = render(shell());
  expect(screen.getByRole("button")).toHaveAttribute("aria-pressed", "false");
  fireEvent.click(screen.getByRole("button"));
  expect(container.querySelector(".christmas-snowflake")).toBeInTheDocument();
  act(() => {
    localStorage.clear();
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
  });
  expect(screen.getByRole("button")).toHaveAttribute("aria-pressed", "false");
});

it("shows decorations only inside the configured route segment", () => {
  const { container, rerender } = render(shell("/workspace/demo", "/workspace/"));
  expect(screen.getByRole("button")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button"));
  expect(container.querySelector(".christmas-snowflake")).toBeInTheDocument();
  rerender(shell("/workspace-other"));
  expect(screen.queryByRole("button")).toBeNull();
  expect(container.querySelector("svg")).toBeNull();
  rerender(shell("/workspace", ""));
  expect(screen.queryByRole("button")).toBeNull();
  rerender(shell("/elsewhere", "/"));
  expect(screen.getByRole("button")).toBeInTheDocument();
});

it("keeps the switch usable when browser storage is blocked", () => {
  const blocked = () => { throw new DOMException("Storage blocked", "SecurityError"); };
  jest.spyOn(Storage.prototype, "getItem").mockImplementation(blocked);
  jest.spyOn(Storage.prototype, "setItem").mockImplementation(blocked);
  render(shell());
  const toggle = screen.getByRole("button");
  expect(toggle).toHaveAttribute("aria-pressed", "false");
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-pressed", "true");
});
