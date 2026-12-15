import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SeasonalThemeSettings } from "../SeasonalThemeSettings";

let stored = { seasonal_theme: "off", seasonal_theme_default_on: false };
let rejectSave = false;
const originalFetch = global.fetch;

beforeEach(() => {
  stored = { seasonal_theme: "off", seasonal_theme_default_on: false };
  rejectSave = false;
  global.fetch = jest.fn(async (_url, init) => {
    const write = init?.method === "PATCH";
    const ok = !(write && rejectSave);
    if (write && ok) stored = JSON.parse(String(init?.body));
    return { ok, json: async () => ({ success: ok, data: stored }) } as Response;
  });
});
afterEach(() => { global.fetch = originalFetch; });

it("offers a neutral event and can turn an existing event off", async () => {
  const first = render(<SeasonalThemeSettings />);
  const picker = screen.getByLabelText("Featured event");
  await waitFor(() => expect(picker).toBeEnabled());
  expect(picker).toHaveValue("off");
  expect(screen.getAllByRole("option").map(option => option.textContent)).toEqual([
    "Off", "Celebration", "Halloween", "Summer Holidays (Tropical)", "Winter Holidays",
  ]);
  fireEvent.change(picker, { target: { value: "celebration" } });
  fireEvent.click(screen.getByRole("checkbox", { name: "Turn on by default for users" }));
  fireEvent.click(screen.getByRole("button", { name: "Save theme" }));
  await screen.findByText("Seasonal theme saved.");
  expect(stored).toEqual({ seasonal_theme: "celebration", seasonal_theme_default_on: true });
  first.unmount();
  render(<SeasonalThemeSettings />);
  const reloaded = screen.getByLabelText("Featured event");
  await waitFor(() => expect(reloaded).toHaveValue("celebration"));
  expect(screen.getByRole("checkbox", { name: "Turn on by default for users" })).toBeChecked();
  fireEvent.change(reloaded, { target: { value: "off" } });
  fireEvent.click(screen.getByRole("button", { name: "Save theme" }));
  await screen.findByText("Seasonal theme saved.");
  expect(stored).toEqual({ seasonal_theme: "off", seasonal_theme_default_on: false });
});

it("allows retry after a failed save and disables editing in View as", async () => {
  const { rerender } = render(<SeasonalThemeSettings />);
  const picker = screen.getByLabelText("Featured event");
  await waitFor(() => expect(picker).toBeEnabled());
  fireEvent.change(picker, { target: { value: "halloween" } });
  rejectSave = true;
  fireEvent.click(screen.getByRole("button", { name: "Save theme" }));
  await screen.findByRole("alert");
  expect(stored).toEqual({ seasonal_theme: "off", seasonal_theme_default_on: false });
  expect(screen.getByRole("button", { name: "Save theme" })).toBeEnabled();
  rerender(<SeasonalThemeSettings readOnly />);
  expect(picker).toBeDisabled();
  expect(screen.getByRole("button", { name: "Save theme" })).toBeDisabled();
});
