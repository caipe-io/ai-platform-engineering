import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SeasonalThemeSettings } from "../SeasonalThemeSettings";

let stored = "off";
let rejectSave = false;
const originalFetch = global.fetch;

beforeEach(() => {
  stored = "off";
  rejectSave = false;
  global.fetch = jest.fn(async (_url, init) => {
    const write = init?.method === "PATCH";
    const ok = !(write && rejectSave);
    if (write && ok) stored = JSON.parse(String(init?.body)).seasonal_theme;
    return { ok, json: async () => ({ success: ok, data: { seasonal_theme: stored } }) } as Response;
  });
});
afterEach(() => { global.fetch = originalFetch; });

it("offers a neutral event and can turn an existing event off", async () => {
  const first = render(<SeasonalThemeSettings />);
  const picker = screen.getByLabelText("Featured event");
  await waitFor(() => expect(picker).toBeEnabled());
  expect(picker).toHaveValue("off");
  expect(screen.getAllByRole("option").map(option => option.textContent)).toEqual([
    "Off", "Celebration", "Halloween", "Summer Holidays (Tropical)",
  ]);
  fireEvent.change(picker, { target: { value: "celebration" } });
  fireEvent.click(screen.getByRole("button", { name: "Save theme" }));
  await screen.findByText("Seasonal theme saved.");
  expect(stored).toBe("celebration");
  first.unmount();
  render(<SeasonalThemeSettings />);
  const reloaded = screen.getByLabelText("Featured event");
  await waitFor(() => expect(reloaded).toHaveValue("celebration"));
  fireEvent.change(reloaded, { target: { value: "off" } });
  fireEvent.click(screen.getByRole("button", { name: "Save theme" }));
  await screen.findByText("Seasonal theme saved.");
  expect(stored).toBe("off");
});

it("allows retry after a failed save and disables editing in View as", async () => {
  const { rerender } = render(<SeasonalThemeSettings />);
  const picker = screen.getByLabelText("Featured event");
  await waitFor(() => expect(picker).toBeEnabled());
  fireEvent.change(picker, { target: { value: "halloween" } });
  rejectSave = true;
  fireEvent.click(screen.getByRole("button", { name: "Save theme" }));
  await screen.findByRole("alert");
  expect(stored).toBe("off");
  expect(screen.getByRole("button", { name: "Save theme" })).toBeEnabled();
  rerender(<SeasonalThemeSettings readOnly />);
  expect(picker).toBeDisabled();
  expect(screen.getByRole("button", { name: "Save theme" })).toBeDisabled();
});
