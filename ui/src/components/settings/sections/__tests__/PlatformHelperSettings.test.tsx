import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { PlatformHelperSettings } from "../PlatformHelperSettings";

const mockRefresh = jest.fn();
const mockFetch = jest.fn();

jest.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: mockRefresh }),
}));

function config(enabled: boolean, available = true) {
  return {
    platform_helper_available: available,
    platform_helper_enabled: enabled,
    platform_helper_retention_days: 90,
    platform_mcp_external_available: available,
  };
}

function json(body: unknown, ok = true) {
  return { ok, json: async () => body };
}

const originalFetch = global.fetch;
beforeEach(() => {
  jest.clearAllMocks();
  mockFetch.mockReset();
  global.fetch = mockFetch;
});
afterEach(() => { global.fetch = originalFetch; });

it("saves the admin switch and refreshes the application launcher", async () => {
  mockFetch.mockResolvedValueOnce(json({ success: true, data: config(true) }));
  mockFetch.mockResolvedValueOnce(json({ success: true, data: { platform_helper_enabled: false } }));
  render(<PlatformHelperSettings />);

  const control = screen.getByRole("switch", { name: "Show the CAIPE helper" });
  await waitFor(() => expect(control).toBeChecked());
  expect(screen.getByRole("link", { name: "Open client setup" })).toHaveAttribute("href", "/settings/connect");
  fireEvent.click(control);
  expect(mockFetch).toHaveBeenLastCalledWith("/api/admin/platform-config", expect.objectContaining({
    method: "PATCH",
    body: JSON.stringify({ platform_helper_enabled: false }),
  }));
  expect(await screen.findByText("Saved")).toBeInTheDocument();
  expect(control).not.toBeChecked();
  expect(mockRefresh).toHaveBeenCalledTimes(1);
});

it("keeps the saved value when permission is denied", async () => {
  mockFetch.mockResolvedValueOnce(json({ success: true, data: config(true) }));
  mockFetch.mockResolvedValueOnce(json({ success: false, error: "Admin access required" }, false));
  render(<PlatformHelperSettings />);
  const control = screen.getByRole("switch");
  await waitFor(() => expect(control).toBeChecked());
  fireEvent.click(control);
  expect(await screen.findByRole("alert")).toHaveTextContent("Admin access required");
  expect(control).toBeChecked();
  expect(mockRefresh).not.toHaveBeenCalled();
});

it("uses the configured app name for the helper switch", async () => {
  const runtime = window as Window & { __APP_CONFIG__?: Record<string, unknown> };
  const originalConfig = runtime.__APP_CONFIG__;
  runtime.__APP_CONFIG__ = { ...originalConfig, appName: "Example Workspace" };
  mockFetch.mockResolvedValueOnce(json({ success: true, data: config(true) }));
  try {
    render(<PlatformHelperSettings />);
    const control = screen.getByRole("switch", { name: "Show the Example Workspace helper" });
    await waitFor(() => expect(control).toBeChecked());
  } finally {
    runtime.__APP_CONFIG__ = originalConfig;
  }
});

it.each([
  { available: false, readOnly: false },
  { available: true, readOnly: true },
])("disables editing when the deployment or view forbids it", async ({ available, readOnly }) => {
  mockFetch.mockResolvedValueOnce(json({ success: true, data: config(available, available) }));
  render(<PlatformHelperSettings readOnly={readOnly} />);
  await waitFor(() => expect(screen.queryByText("Loading helper settings…")).not.toBeInTheDocument());
  const control = screen.getByRole("switch");
  expect(control).toBeDisabled();
  expect(screen.getByRole("spinbutton", { name: "Helper chat expiry (days)" })).toBeDisabled();
  fireEvent.click(control);
  expect(mockFetch).toHaveBeenCalledTimes(1);
});

it("saves a custom Helper chat expiry in days", async () => {
  mockFetch.mockResolvedValueOnce(json({ success: true, data: config(true) }));
  mockFetch.mockResolvedValueOnce(json({ success: true, data: { platform_helper_retention_days: 120 } }));
  render(<PlatformHelperSettings />);
  const expiry = await screen.findByRole("spinbutton", { name: "Helper chat expiry (days)" });
  const save = screen.getByRole("button", { name: "Save" });
  expect(expiry).toHaveValue(90);
  expect(save).toBeDisabled();
  expect(screen.queryByText("Private knowledge collection")).not.toBeInTheDocument();
  fireEvent.change(expiry, { target: { value: "0" } });
  expect(save).toBeDisabled();
  fireEvent.change(expiry, { target: { value: "120" } });
  fireEvent.click(save);
  expect(mockFetch).toHaveBeenLastCalledWith("/api/admin/platform-config", expect.objectContaining({
    method: "PATCH", body: JSON.stringify({ platform_helper_retention_days: 120 }),
  }));
  expect(await screen.findByText("Saved")).toBeInTheDocument();
  expect(expiry).toHaveValue(120);
  expect(save).toBeDisabled();
});

it("warns before shortening expiry and writes only after confirmation", async () => {
  mockFetch.mockResolvedValueOnce(json({ success: true, data: config(true) }));
  mockFetch.mockResolvedValueOnce(json({ success: true, data: { platform_helper_retention_days: 1 } }));
  render(<PlatformHelperSettings />);
  const expiry = await screen.findByRole("spinbutton", { name: "Helper chat expiry (days)" });
  fireEvent.change(expiry, { target: { value: "1" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(screen.getByRole("dialog", { name: "Shorten Helper chat expiry?" })).toHaveTextContent("This applies to everyone.");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(mockFetch).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm shorter expiry" }));
  expect(await screen.findByText("Saved")).toBeInTheDocument();
  expect(mockFetch).toHaveBeenLastCalledWith("/api/admin/platform-config", expect.objectContaining({
    method: "PATCH", body: JSON.stringify({ platform_helper_retention_days: 1 }),
  }));
});
