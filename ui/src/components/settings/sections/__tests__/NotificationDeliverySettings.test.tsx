import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { ToastProvider } from "@/components/ui/toast";

import { NotificationDeliverySettings } from "../NotificationDeliverySettings";

const view = {
  global: {
    channels: { in_app: true, web_push: false, webex: false, slack: false },
  },
  webPushPublicKey: null,
  sources: [
    {
      id: "app:example-app",
      label: "Example app",
      subscription: { enabled: false },
      events: [{ id: "report.ready", label: "Report ready", subscription: {} }],
    },
  ],
};
const response = (data: unknown) => ({
  ok: true,
  json: async () => ({ success: true, data }),
});

describe("notification delivery settings", () => {
  beforeEach(() => {
    global.fetch = jest.fn(async (url, options) => {
      if (options?.method === "PATCH")
        return response({ saved: true }) as Response;
      if (String(url).endsWith("/channels"))
        return response({
          in_app: true,
          web_push: false,
          webex: false,
          slack: false,
        }) as Response;
      return response(view) as Response;
    });
  });
  it("shows app-owned types, subscription and external delivery opt-ins", async () => {
    render(<NotificationDeliverySettings />);
    expect(
      await screen.findByRole("switch", { name: "Subscribe to Example app" }),
    ).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText("What you follow")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("switch", { name: "Subscribe to Example app" }),
    );
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        "/api/notifications/subscriptions",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ sourceId: "app:example-app", enabled: true }),
        }),
      ),
    );
    await userEvent.click(screen.getByRole("tab", { name: "Delivery" }));
    expect(screen.getByRole("switch", { name: "Enable Slack" })).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("switch", { name: "Enable Browser web push" })).toBeDisabled();
  });
  it("keeps event overrides behind the row disclosure", async () => {
    render(<NotificationDeliverySettings />);
    const disclosure = await screen.findByRole("button", { name: "Delivery channels for Report ready" });
    expect(disclosure).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("checkbox", { name: "Report ready: In-app inbox" })).toBeNull();

    fireEvent.click(disclosure);
    expect(disclosure).toHaveAttribute("aria-expanded", "true");
    const inbox = screen.getByRole("checkbox", { name: "Report ready: In-app inbox" });
    expect(inbox).toBeChecked();
    fireEvent.click(inbox);
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(
      "/api/notifications/subscriptions",
      expect.objectContaining({ body: JSON.stringify({
        sourceId: "app:example-app", eventType: "report.ready", channels: { in_app: false },
      }) }),
    ));
    fireEvent.click(disclosure);
    expect(screen.queryByRole("checkbox", { name: "Report ready: In-app inbox" })).toBeNull();
  });

  it("keeps a quiet-hours draft across another save and clears it after saving", async () => {
    let quietHours = { enabled: true, start: "21:00", end: "07:00", timeZone: "UTC" };
    const fetchMock = jest.mocked(fetch);
    fetchMock.mockImplementation(async (url, options) => {
      if (options?.method === "PATCH") {
        const patch = JSON.parse(String(options.body));
        if (patch.quietHours) quietHours = { ...patch.quietHours, timeZone: "Etc/UTC" };
        return response({ saved: true }) as Response;
      }
      if (String(url).endsWith("/channels")) return response({ in_app: true }) as Response;
      return response({ ...view, global: { ...view.global, quietHours } }) as Response;
    });
    render(<NotificationDeliverySettings />);
    await userEvent.click(screen.getByRole("tab", { name: "Delivery" }));
    const start = await screen.findByLabelText("Quiet hours start");
    expect(start).toHaveValue("21:00");
    fireEvent.change(start, { target: { value: "23:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Pause for 1 hour" }));
    await screen.findByText("Notification preferences saved.");
    expect(start).toHaveValue("23:00");

    fireEvent.click(screen.getByRole("button", { name: "Save quiet hours" }));
    await waitFor(() => expect(screen.getByLabelText("Quiet hours time zone")).toHaveValue("Etc/UTC"));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/notifications/subscriptions",
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({
        quietHours: { enabled: true, start: "23:00", end: "07:00", timeZone: "UTC" },
      }) }),
    );
  });

  it("lets a user turn off an unavailable channel", async () => {
    const fetchMock = jest.mocked(fetch);
    fetchMock.mockImplementation(async (url, options) => {
      if (options?.method === "PATCH") return response({ saved: true }) as Response;
      if (String(url).endsWith("/channels")) return response({ in_app: true, slack: false }) as Response;
      return response({ ...view, global: { channels: { ...view.global.channels, slack: true } } }) as Response;
    });
    render(<NotificationDeliverySettings />);
    await userEvent.click(screen.getByRole("tab", { name: "Delivery" }));
    const channel = await screen.findByRole("switch", { name: "Enable Slack" });
    expect(channel).toHaveAttribute("aria-checked", "true");
    expect(channel).toBeEnabled();
    fireEvent.click(channel);
    await screen.findByText("Notification preferences saved.");
    expect(fetchMock).toHaveBeenCalledWith("/api/notifications/subscriptions", expect.objectContaining({
      method: "PATCH",
      body: JSON.stringify({ channels: { slack: false } }),
    }));
  });

  it("lists named follows by resource type and removes a follow with the shared bell", async () => {
    const fetchMock = jest.mocked(fetch);
    fetchMock.mockImplementation(async (url, options) => {
      const resourceType = new URL(String(url), "https://example.test").searchParams.get("type");
      if (resourceType) {
        return response({ resources: resourceType === "workflow" ? [{ id: "example-flow", name: "Example workflow" }] : [] }) as Response;
      }
      if (options?.method === "PATCH") return response({ enabled: false }) as Response;
      if (String(url).endsWith("/channels")) return response({ in_app: true }) as Response;
      return response(view) as Response;
    });
    render(<ToastProvider><NotificationDeliverySettings /></ToastProvider>);
    expect(screen.getByRole("tab", { name: "Events" })).toHaveAttribute("aria-selected", "true");
    await userEvent.click(screen.getByRole("tab", { name: "Following" }));
    const workflows = screen.getByRole("region", { name: "Workflows" });
    expect(await within(workflows).findByRole("link", { name: "Example workflow" })).toHaveAttribute("href", "/workflows?workflow=example-flow");
    const bell = within(workflows).getByRole("button", { name: "Notifications for Example workflow" });
    expect(bell).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(bell);
    expect(await within(workflows).findByText("None followed")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("/api/notifications/follows", expect.objectContaining({
      method: "PATCH", body: JSON.stringify({ type: "workflow", id: "example-flow", enabled: false }),
    }));
    expect(screen.getByRole("button", { name: "Pause for 1 hour" })).toBeInTheDocument();
  });

  it("pauses updates without changing channel choices", async () => {
    render(<NotificationDeliverySettings />);
    const buttons = await screen.findAllByRole("button", {
      name: "Pause for 1 hour",
    });
    fireEvent.click(buttons[0]);
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        "/api/notifications/subscriptions",
        expect.objectContaining({
          method: "PATCH",
          body: expect.stringContaining("pausedUntil"),
        }),
      ),
    );
  });
});
