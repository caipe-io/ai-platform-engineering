import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SeasonalThemeSettings } from "../SeasonalThemeSettings";

let stored: { seasonal_theme: string; seasonal_theme_default_on: boolean; seasonal_snow_style?: string };
let rejectSave = false;
let loseSaveResponse = false;
const originalFetch = global.fetch;

beforeEach(() => {
  stored = { seasonal_theme: "off", seasonal_theme_default_on: false };
  rejectSave = false;
  loseSaveResponse = false;
  global.fetch = jest.fn(async (_url, init) => {
    const write = init?.method === "PATCH";
    const ok = !(write && rejectSave);
    const changes = write ? JSON.parse(String(init?.body)) : null;
    if (write && ok) {
      stored = { ...stored, ...changes };
      if (loseSaveResponse) throw new Error("Connection lost after commit");
    }
    return { ok, json: async () => ({ success: ok, data: write ? changes : stored }) } as Response;
  });
});
afterEach(() => { global.fetch = originalFetch; });

it("offers Winter Holidays and can turn the theme off", async () => {
  const first = render(<SeasonalThemeSettings />);
  const picker = screen.getByLabelText("Featured event");
  await waitFor(() => expect(picker).toBeEnabled());
  expect(picker).toHaveValue("off");
  expect(screen.getAllByRole("option").map(option => option.textContent)).toEqual([
    "Off", "Winter Holidays",
  ]);
  fireEvent.change(picker, { target: { value: "holidays" } });
  fireEvent.click(screen.getByRole("checkbox", { name: "Turn on by default for users" }));
  fireEvent.click(screen.getByRole("button", { name: "Save theme" }));
  await screen.findByText("Seasonal theme saved.");
  expect(stored).toEqual({ seasonal_theme: "holidays", seasonal_theme_default_on: true });
  first.unmount();
  render(<SeasonalThemeSettings />);
  const reloaded = screen.getByLabelText("Featured event");
  await waitFor(() => expect(reloaded).toHaveValue("holidays"));
  expect(screen.getByRole("checkbox", { name: "Turn on by default for users" })).toBeChecked();
  fireEvent.change(reloaded, { target: { value: "off" } });
  fireEvent.click(screen.getByRole("button", { name: "Save theme" }));
  await screen.findByText("Seasonal theme saved.");
  expect(stored).toEqual({ seasonal_theme: "off", seasonal_theme_default_on: false });
});

it("saves Light snow independently of the theme and reloads the selection", async () => {
  stored = { seasonal_theme: "holidays", seasonal_theme_default_on: false };
  const first = render(<SeasonalThemeSettings />);
  const snowEffect = await screen.findByRole("combobox", { name: "Snow effect" });
  expect(snowEffect).toHaveValue("snowflakes");

  fireEvent.change(snowEffect, { target: { value: "light" } });
  fireEvent.click(screen.getByRole("button", { name: "Save theme" }));
  await screen.findByText("Seasonal theme saved.");
  expect(global.fetch).toHaveBeenLastCalledWith("/api/admin/platform-config", expect.objectContaining({
    method: "PATCH",
    body: JSON.stringify({ seasonal_snow_style: "light" }),
  }));

  first.unmount();
  const { rerender } = render(<SeasonalThemeSettings />);
  expect(await screen.findByRole("combobox", { name: "Snow effect" })).toHaveValue("light");
  expect(screen.getByRole("checkbox", { name: "Turn on by default for users" })).not.toBeChecked();
  rerender(<SeasonalThemeSettings readOnly />);
  expect(screen.getByRole("combobox", { name: "Snow effect" })).toBeDisabled();
});

it("allows retry after a failed save and disables editing in View as", async () => {
  const { rerender } = render(<SeasonalThemeSettings />);
  const picker = screen.getByLabelText("Featured event");
  await waitFor(() => expect(picker).toBeEnabled());
  fireEvent.change(picker, { target: { value: "holidays" } });
  rejectSave = true;
  fireEvent.click(screen.getByRole("button", { name: "Save theme" }));
  await screen.findByRole("alert");
  expect(stored).toEqual({ seasonal_theme: "off", seasonal_theme_default_on: false });
  expect(screen.getByRole("button", { name: "Save theme" })).toBeEnabled();
  rerender(<SeasonalThemeSettings readOnly />);
  expect(picker).toBeDisabled();
  expect(screen.getByRole("button", { name: "Save theme" })).toBeDisabled();
});

it("can restore the previous event after a committed save loses its response", async () => {
  render(<SeasonalThemeSettings />);
  const picker = screen.getByLabelText("Featured event");
  const save = screen.getByRole("button", { name: "Save theme" });
  await waitFor(() => expect(picker).toBeEnabled());
  fireEvent.change(picker, { target: { value: "holidays" } });
  loseSaveResponse = true;
  fireEvent.click(save);
  await screen.findByRole("alert");
  expect(stored.seasonal_theme).toBe("holidays");

  // Another admin can change an unrelated field before this retry.
  stored.seasonal_snow_style = "light";
  loseSaveResponse = false;
  fireEvent.change(picker, { target: { value: "off" } });
  expect(save).toBeEnabled();
  fireEvent.click(save);
  await screen.findByText("Seasonal theme saved.");
  expect(stored).toEqual({
    seasonal_theme: "off", seasonal_theme_default_on: false, seasonal_snow_style: "light",
  });
  expect(save).toBeDisabled();
});

it("can restore the previous default and snow effect after a committed save loses its response", async () => {
  stored = { seasonal_theme: "holidays", seasonal_theme_default_on: false, seasonal_snow_style: "snowflakes" };
  render(<SeasonalThemeSettings />);
  const snowEffect = await screen.findByRole("combobox", { name: "Snow effect" });
  const defaultOn = screen.getByRole("checkbox", { name: "Turn on by default for users" });
  const save = screen.getByRole("button", { name: "Save theme" });
  fireEvent.click(defaultOn);
  fireEvent.change(snowEffect, { target: { value: "light" } });
  loseSaveResponse = true;
  fireEvent.click(save);
  await screen.findByRole("alert");
  expect(stored).toMatchObject({ seasonal_theme_default_on: true, seasonal_snow_style: "light" });

  loseSaveResponse = false;
  fireEvent.click(defaultOn);
  fireEvent.change(snowEffect, { target: { value: "snowflakes" } });
  expect(save).toBeEnabled();
  fireEvent.click(save);
  await screen.findByText("Seasonal theme saved.");
  expect(stored).toMatchObject({ seasonal_theme_default_on: false, seasonal_snow_style: "snowflakes" });
  expect(global.fetch).toHaveBeenLastCalledWith("/api/admin/platform-config", expect.objectContaining({
    method: "PATCH",
    body: JSON.stringify({ seasonal_theme_default_on: false, seasonal_snow_style: "snowflakes" }),
  }));
});
