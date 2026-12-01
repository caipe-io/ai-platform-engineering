import { fireEvent, render, screen } from "@testing-library/react";

import { NotificationDefaultsSettings } from "../NotificationDefaultsSettings";
import { NOTIFICATION_EVENT_CATALOG, NOTIFICATION_EVENT_TYPES } from "@/lib/notifications/taxonomy";

const originalFetch = global.fetch;

function mockPlatformConfig() {
  const defaults = Object.fromEntries(
    NOTIFICATION_EVENT_TYPES.map((type) => [type, NOTIFICATION_EVENT_CATALOG[type].defaultEnabled]),
  );
  const fetchMock = jest.fn(async (_path: string, init?: RequestInit) => ({
    ok: true,
    json: async () => init?.method === "PATCH"
      ? { success: true }
      : { success: true, data: { notification_defaults: defaults } },
  }));
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

afterEach(() => {
  global.fetch = originalFetch;
});

it("shows the default for each event and saves only the event that was changed", async () => {
  const fetchMock = mockPlatformConfig();
  render(<NotificationDefaultsSettings />);

  const workflow = await screen.findByRole("switch", { name: "Workflow completed" });
  expect(workflow).toHaveAttribute("aria-checked", "false");
  expect(screen.getByRole("switch", { name: "Service degraded" })).toHaveAttribute("aria-checked", "true");

  fireEvent.click(workflow);
  expect(await screen.findByText("Saved")).toBeInTheDocument();
  expect(workflow).toHaveAttribute("aria-checked", "true");
  expect(fetchMock).toHaveBeenLastCalledWith("/api/admin/platform-config", expect.objectContaining({
    method: "PATCH",
    body: JSON.stringify({ notification_defaults: { "workflow.completed": true } }),
  }));
  expect(screen.getByRole("switch", { name: "Workflow failed" })).toHaveAttribute("aria-checked", "false");
});

it("makes event defaults read-only in admin simulation", async () => {
  const fetchMock = mockPlatformConfig();
  render(<NotificationDefaultsSettings readOnly />);

  const workflow = await screen.findByRole("switch", { name: "Workflow completed" });
  expect(workflow).toBeDisabled();
  fireEvent.click(workflow);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
