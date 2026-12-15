import { seasonalThemeChanged } from "@/lib/seasonal-theme";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { SeasonalMark, SeasonalLights, SeasonalBackdrop, SeasonalSwitch, SeasonalTheme } from "../SeasonalTheme";

function shell(pathname = "/workspace", route = "/workspace") {
  return (
    <SeasonalTheme pathname={pathname} route={route}>
      <header>
        <SeasonalLights />
        <SeasonalSwitch />
        <SeasonalMark><span>Avatar</span></SeasonalMark>
      </header>
      <SeasonalMark><span>Brand</span></SeasonalMark>
      <SeasonalBackdrop />
    </SeasonalTheme>
  );
}

let offered: string;
let defaultOn: boolean;
const originalFetch = global.fetch;
beforeEach(() => {
  offered = "celebration";
  defaultOn = false;
  global.fetch = jest.fn(async () => ({
    ok: true,
    json: async () => ({ success: true, data: { seasonal_theme: offered, seasonal_theme_default_on: defaultOn } }),
  } as Response));
  localStorage.clear();
  jest.useFakeTimers().setSystemTime(new Date(2026, 11, 15));
});
afterEach(() => {
  global.fetch = originalFetch;
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it("requires opt-in even in December and remembers both choices across reloads", async () => {
  const { container, unmount } = render(shell());
  const toggle = await screen.findByRole("button", { name: "Celebration" });
  expect(toggle).toHaveAttribute("aria-pressed", "false");
  expect(container.querySelector("header > [aria-hidden], .seasonal-particle")).toBeNull();
  expect(screen.getByText("Brand").nextElementSibling).toBeNull();

  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-pressed", "true");
  expect(container.querySelector("header > [aria-hidden]")).toBeInTheDocument();
  expect(screen.getByText("Brand").nextElementSibling).toHaveAttribute("aria-hidden", "true");
  expect(container.querySelector(".seasonal-particle")).toBeInTheDocument();
  unmount();

  const reloaded = render(shell());
  expect(await screen.findByRole("button")).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(screen.getByRole("button"));
  expect(reloaded.container.querySelector("header > [aria-hidden], .seasonal-particle")).toBeNull();
  expect(screen.getByText("Brand").nextElementSibling).toBeNull();
  reloaded.unmount();
  render(shell());
  expect(await screen.findByRole("button")).toHaveAttribute("aria-pressed", "false");
});

it("defaults off outside December and syncs overrides and resets from other tabs", async () => {
  jest.setSystemTime(new Date(2026, 5, 15));
  const { container } = render(shell());
  expect(await screen.findByRole("button")).toHaveAttribute("aria-pressed", "false");
  fireEvent.click(screen.getByRole("button"));
  expect(container.querySelector(".seasonal-particle")).toBeInTheDocument();
  act(() => {
    localStorage.clear();
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
  });
  expect(await screen.findByRole("button")).toHaveAttribute("aria-pressed", "false");
});

it("shows decorations only inside the configured route segment", async () => {
  const { container, rerender } = render(shell("/workspace/demo", "/workspace/"));
  expect(await screen.findByRole("button")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button"));
  expect(container.querySelector(".seasonal-particle")).toBeInTheDocument();
  rerender(shell("/workspace-other"));
  expect(screen.queryByRole("button")).toBeNull();
  expect(container.querySelector("svg")).toBeNull();
  rerender(shell("/workspace", ""));
  expect(screen.queryByRole("button")).toBeNull();
  rerender(shell("/elsewhere", "/"));
  expect(await screen.findByRole("button")).toBeInTheDocument();
});

it("keeps the switch usable when browser storage is blocked", async () => {
  const blocked = () => { throw new DOMException("Storage blocked", "SecurityError"); };
  jest.spyOn(Storage.prototype, "getItem").mockImplementation(blocked);
  jest.spyOn(Storage.prototype, "setItem").mockImplementation(blocked);
  render(shell());
  const toggle = await screen.findByRole("button");
  expect(toggle).toHaveAttribute("aria-pressed", "false");
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-pressed", "true");
});

it("hides the switch until an admin offers an event and requires opt-in to each new event", async () => {
  offered = "off";
  const { container } = render(shell());
  async function offer(value: string) {
    offered = value;
    await act(async () => { window.dispatchEvent(new Event(seasonalThemeChanged)); });
  }
  await offer("off");
  expect(screen.queryByRole("button")).toBeNull();
  await offer("tropical");
  const summer = screen.getByRole("button", { name: "Summer Holidays (Tropical)" });
  expect(summer).toHaveAttribute("aria-pressed", "false");
  fireEvent.click(summer);
  expect(container.querySelector(".seasonal-particle")).toBeInTheDocument();
  await offer("halloween");
  const halloween = screen.getByRole("button", { name: "Halloween" });
  expect(halloween).toHaveAttribute("aria-pressed", "false");
  expect(container.querySelector(".seasonal-particle")).toBeNull();
  fireEvent.click(halloween);
  expect(container.querySelector(".seasonal-particle")).toBeInTheDocument();
  await offer("off");
  expect(screen.queryByRole("button")).toBeNull();
  expect(container.querySelector("svg")).toBeNull();
});

it("uses the admin default and remembers an opt-out for the event across reloads", async () => {
  defaultOn = true;
  const { unmount } = render(shell());
  const toggle = await screen.findByRole("button", { name: "Celebration" });
  expect(toggle).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-pressed", "false");
  unmount();
  render(shell());
  expect(await screen.findByRole("button", { name: "Celebration" })).toHaveAttribute("aria-pressed", "false");
  offered = "tropical";
  await act(async () => { window.dispatchEvent(new Event(seasonalThemeChanged)); });
  expect(screen.getByRole("button", { name: "Summer Holidays (Tropical)" })).toHaveAttribute("aria-pressed", "true");
});

it("adds winter snow, lights and Santa hats to the brand and avatar only when enabled", async () => {
  offered = "holidays";
  const { container } = render(shell());
  const toggle = await screen.findByRole("button", { name: "Winter Holidays" });
  expect(container.querySelector(".seasonal-backdrop")).toBeNull();
  expect(screen.queryByTestId("seasonal-santa-hat")).toBeNull();
  fireEvent.click(toggle);
  const snow = container.querySelector(".seasonal-backdrop[data-season=holidays]");
  expect(snow).toHaveAttribute("aria-hidden", "true");
  expect(snow?.querySelectorAll(".seasonal-particle.lucide-snowflake")).toHaveLength(31);
  expect(container.querySelector(".seasonal-lights[data-season=holidays]")).toBeInTheDocument();
  const hats = screen.getAllByTestId("seasonal-santa-hat");
  expect(hats).toHaveLength(2);
  for (const label of ["Brand", "Avatar"]) {
    const hat = screen.getByText(label).nextElementSibling;
    expect(hats).toContain(hat);
    expect(hat).toHaveAttribute("aria-hidden", "true");
  }
  fireEvent.click(toggle);
  expect(container.querySelector(".seasonal-backdrop")).toBeNull();
  expect(screen.queryByTestId("seasonal-santa-hat")).toBeNull();
});
