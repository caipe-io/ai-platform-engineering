import { seasonalThemeChanged } from "@/lib/seasonal-theme";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { SeasonalMark, SeasonalLights, SeasonalSnow, SeasonalThemePreference, SeasonalTheme } from "../SeasonalTheme";

function shell(pathname = "/workspace", route = "/workspace") {
  return (
    <SeasonalTheme pathname={pathname} route={route}>
      <header>
        <SeasonalLights />
        <SeasonalMark><span>Avatar</span></SeasonalMark>
      </header>
      <SeasonalThemePreference />
      <SeasonalMark><span>Brand</span></SeasonalMark>
      <SeasonalSnow />
    </SeasonalTheme>
  );
}

let offered: string;
let defaultOn: boolean;
let snowStyle: string | undefined;
const originalFetch = global.fetch;
beforeEach(() => {
  offered = "holidays";
  defaultOn = false;
  snowStyle = undefined;
  global.fetch = jest.fn(async () => ({
    ok: true,
    json: async () => ({
      success: true,
      data: { seasonal_theme: offered, seasonal_theme_default_on: defaultOn, seasonal_snow_style: snowStyle },
    }),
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
  const toggle = await screen.findByRole("switch", { name: "Winter Holidays" });
  expect(toggle).toHaveAttribute("aria-checked", "false");
  expect(container.querySelector("header > [aria-hidden], .seasonal-particle")).toBeNull();
  expect(screen.getByText("Brand").nextElementSibling).toBeNull();

  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-checked", "true");
  expect(container.querySelector("header > [aria-hidden]")).toBeInTheDocument();
  expect(screen.getByText("Brand").nextElementSibling).toHaveAttribute("aria-hidden", "true");
  expect(container.querySelector(".seasonal-particle")).toBeInTheDocument();
  unmount();

  const reloaded = render(shell());
  expect(await screen.findByRole("switch")).toHaveAttribute("aria-checked", "true");
  fireEvent.click(screen.getByRole("switch"));
  expect(reloaded.container.querySelector("header > [aria-hidden], .seasonal-particle")).toBeNull();
  expect(screen.getByText("Brand").nextElementSibling).toBeNull();
  reloaded.unmount();
  render(shell());
  expect(await screen.findByRole("switch")).toHaveAttribute("aria-checked", "false");
});

it("defaults off outside December and syncs overrides and resets from other tabs", async () => {
  jest.setSystemTime(new Date(2026, 5, 15));
  const { container } = render(shell());
  expect(await screen.findByRole("switch")).toHaveAttribute("aria-checked", "false");
  fireEvent.click(screen.getByRole("switch"));
  expect(container.querySelector(".seasonal-particle")).toBeInTheDocument();
  act(() => {
    localStorage.clear();
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
  });
  expect(await screen.findByRole("switch")).toHaveAttribute("aria-checked", "false");
});

it("shows decorations only inside the configured route segment", async () => {
  const { container, rerender } = render(shell("/workspace/demo", "/workspace/"));
  expect(await screen.findByRole("switch")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("switch"));
  expect(container.querySelector(".seasonal-particle")).toBeInTheDocument();
  rerender(shell("/workspace-other"));
  expect(screen.queryByRole("switch")).toBeNull();
  expect(container.querySelector("svg")).toBeNull();
  rerender(shell("/settings/appearance"));
  const preference = await screen.findByRole("switch");
  expect(preference).toBeChecked();
  expect(container.querySelector(".seasonal-lights, .seasonal-snow-overlay")).toBeNull();
  fireEvent.click(preference);
  rerender(shell("/workspace/demo"));
  expect(container.querySelector(".seasonal-snow-overlay")).toBeNull();
  rerender(shell("/settings/appearance", ""));
  expect(screen.queryByRole("switch")).toBeNull();
  rerender(shell("/elsewhere", "/"));
  expect(await screen.findByRole("switch")).toBeInTheDocument();
});

it("keeps the switch usable when browser storage is blocked", async () => {
  const blocked = () => { throw new DOMException("Storage blocked", "SecurityError"); };
  jest.spyOn(Storage.prototype, "getItem").mockImplementation(blocked);
  jest.spyOn(Storage.prototype, "setItem").mockImplementation(blocked);
  render(shell());
  const toggle = await screen.findByRole("switch");
  expect(toggle).toHaveAttribute("aria-checked", "false");
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-checked", "true");
});

it("hides retired events even when an admin had turned them on by default", async () => {
  defaultOn = true;
  const { container } = render(shell());
  expect(await screen.findByRole("switch", { name: "Winter Holidays" })).toHaveAttribute("aria-checked", "true");
  offered = "celebration";
  await act(async () => { window.dispatchEvent(new Event(seasonalThemeChanged)); });
  expect(screen.queryByRole("switch")).toBeNull();
  expect(container.querySelector(".seasonal-snow-overlay")).toBeNull();
});

it("uses the admin default and remembers an opt-out for the event across reloads", async () => {
  defaultOn = true;
  const { unmount } = render(shell());
  const toggle = await screen.findByRole("switch", { name: "Winter Holidays" });
  expect(toggle).toHaveAttribute("aria-checked", "true");
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-checked", "false");
  unmount();
  render(shell());
  expect(await screen.findByRole("switch", { name: "Winter Holidays" })).toHaveAttribute("aria-checked", "false");

});

it("adds winter snow, lights and Santa hats to the brand and avatar only when enabled", async () => {
  offered = "holidays";
  const { container } = render(shell());
  const toggle = await screen.findByRole("switch", { name: "Winter Holidays" });
  expect(container.querySelector(".seasonal-snow-overlay")).toBeNull();
  expect(screen.queryByTestId("seasonal-santa-hat")).toBeNull();
  fireEvent.click(toggle);
  const snow = container.querySelector(".seasonal-snow-overlay");
  expect(snow).toHaveAttribute("aria-hidden", "true");
  expect(snow).toHaveClass("pointer-events-none", "z-30");
  expect(snow?.querySelectorAll(".seasonal-particle.lucide-snowflake")).toHaveLength(31);
  const lights = container.querySelector(".seasonal-lights");
  expect(lights).toHaveClass("pointer-events-none");
  const bulbs = lights?.querySelectorAll("span");
  expect(bulbs).toHaveLength(22);
  expect(bulbs?.[0]).toHaveStyle({ background: "#E23B4A", boxShadow: "0 0 6px #E23B4A" });
  expect(bulbs?.[1]).toHaveStyle({ background: "#3D9A62" });
  const hats = screen.getAllByTestId("seasonal-santa-hat");
  expect(hats).toHaveLength(2);
  for (const label of ["Brand", "Avatar"]) {
    const hat = screen.getByText(label).nextElementSibling;
    expect(hats).toContain(hat);
    expect(hat).toHaveAttribute("aria-hidden", "true");
  }
  fireEvent.click(toggle);
  expect(container.querySelector(".seasonal-snow-overlay")).toBeNull();
  expect(screen.queryByTestId("seasonal-santa-hat")).toBeNull();
});

it("refreshes to Light snow without changing the user's decoration preference", async () => {
  const { container } = render(shell());
  const toggle = await screen.findByRole("switch", { name: "Winter Holidays" });
  fireEvent.click(toggle);
  expect(container.querySelector(".seasonal-snow-overlay")).toHaveAttribute("data-snow-style", "snowflakes");

  snowStyle = "light";
  await act(async () => { window.dispatchEvent(new Event(seasonalThemeChanged)); });
  const snow = container.querySelector(".seasonal-snow-overlay");
  expect(snow).toHaveAttribute("data-snow-style", "light");
  expect(snow).toHaveClass("pointer-events-none");
  expect(snow?.querySelectorAll("span.seasonal-particle")).toHaveLength(31);
  expect(snow?.querySelector("svg")).toBeNull();
  expect(toggle).toHaveAttribute("aria-checked", "true");

  fireEvent.click(toggle);
  expect(container.querySelector(".seasonal-snow-overlay")).toBeNull();
});
