/** @jest-environment jsdom */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mockPush = jest.fn();
const mockDeferred = jest.fn();
const mockRequestNavigation = jest.fn();
let mockHasUnsavedChanges = false;

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
}));

jest.mock("@/store/unsaved-changes-store", () => {
  const state = () => ({
    hasUnsavedChanges: mockHasUnsavedChanges,
    requestNavigation: mockRequestNavigation,
    requestDeferredAction: mockDeferred,
  });
  return { useUnsavedChangesStore: Object.assign(state, { getState: state }) };
});

import { NotificationBell } from "../NotificationBell";

afterEach(() => {
  mockHasUnsavedChanges = false;
  mockRequestNavigation.mockClear();
});

it("shows a friendly empty state",async () => {
  global.fetch = jest.fn(async () => ({
    ok: true,
    json: async () => ({
      notifications: [],
      unread_count: 0,
      pagination: { page: 1,page_size: 10,total: 0,total_pages: 1 },
    }),
  })) as jest.Mock;

  render(<NotificationBell enabled />);
  fireEvent.click(await screen.findByRole("button",{ name: "Notifications" }));

  expect(await screen.findByText("You’re all caught up ✅")).toBeInTheDocument();
  expect(screen.getByText("No notifications yet... but why not try to change that?"))
    .toBeInTheDocument();
});

it("shows unread approval outcomes and marks one read when opened", async () => {
  const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("/api/notifications?")) {
      return {
        ok: true,
        json: async () => ({
          notifications: [{
            id: "notification-primary",
            title: "Request rejected",
            message: "Slack: #primary was rejected by Review Admin.",
            href: "/admin?cat=security&tab=approvals&view=history",
            severity: "error",
            created_at: "2026-01-01T00:00:00.000Z",
            read: false,
          }],
          unread_count: 1,
          pagination: { page: 1, page_size: 10, total: 1, total_pages: 1 },
        }),
      } as Response;
    }
    return { ok: true, json: async () => ({ read: true }) } as Response;
  });
  global.fetch = fetchMock;

  render(<NotificationBell enabled />);

  const trigger = await screen.findByRole("button", {
    name: "1 unread notifications",
  });
  fireEvent.click(trigger);
  fireEvent.click(await screen.findByText("Request rejected"));

  expect(mockPush).toHaveBeenCalledWith(
    "/admin/security/approvals?view=history",
  );
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
    "/api/notifications/notification-primary",
    expect.objectContaining({ method: "PATCH" }),
  ));
});

it("labels global platform incidents and their resolved lifecycle",async () => {
  global.fetch = jest.fn(async () => ({
    ok: true,
    json: async () => ({
      notifications: [{
        id: "platform-primary",
        title: "Chat Runtime recovered",
        message: "A platform health audit confirmed recovery.",
        href: "/admin/operations/health",
        severity: "success",
        category: "platform_health",
        source_label: "Platform",
        lifecycle_status: "resolved",
        created_at: "2026-08-20T10:00:00.000Z",
        read: true,
      }],
      unread_count: 0,
      pagination: { page: 1,page_size: 10,total: 1,total_pages: 1 },
    }),
  })) as jest.Mock;

  render(<NotificationBell enabled />);
  fireEvent.click(await screen.findByRole("button",{ name: "Notifications" }));

  expect(await screen.findByText("Platform")).toBeInTheDocument();
  expect(screen.getByText("Resolved")).toBeInTheDocument();
});


it("uses document navigation for callback markers through the existing unsaved-edit guard", async () => {
  global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({
    notifications: [{ id: "notification-example", title: "Example update", message: "Example changed", href: "/notifications/open/" + "a".repeat(64), severity: "info", created_at: "2026-01-01T00:00:00Z", read: true }],
    unread_count: 0, pagination: { page: 1, page_size: 10, total: 1, total_pages: 1 },
  }) })) as jest.Mock;
  render(<NotificationBell enabled />);
  fireEvent.click(await screen.findByRole("button", { name: "Notifications" }));
  fireEvent.click(await screen.findByText("Example update"));
  expect(mockDeferred).toHaveBeenCalledWith(expect.any(Function));
});

it("guards same-tab navigation to settings from the subscriptions panel", async () => {
  mockHasUnsavedChanges = true;
  global.fetch = jest.fn(async (url) => ({
    ok: true,
    json: async () => String(url).startsWith("/api/notifications/subscriptions")
      ? { success: true, data: { sources: [] } }
      : { notifications: [], unread_count: 0, pagination: { page: 1, page_size: 10, total: 0, total_pages: 1 } },
  })) as jest.Mock;
  render(<NotificationBell enabled />);

  fireEvent.click(await screen.findByRole("button", { name: "Notifications" }));
  fireEvent.click(screen.getByRole("button", { name: "Subscriptions" }));
  const link = screen.getByRole("link", { name: "Manage notification settings" });
  fireEvent.click(link, { ctrlKey: true });
  expect(mockRequestNavigation).not.toHaveBeenCalled();
  expect(fireEvent.click(link)).toBe(false);
  expect(mockRequestNavigation).toHaveBeenCalledWith("/settings/notifications");
});

function mockInbox(readAll: (attempt: number) => Promise<Response>) {
  let allRead = false;
  let attempts = 0;
  const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
    if (String(input) === "/api/notifications/read-all") {
      attempts += 1;
      const result = await readAll(attempts);
      if (result.ok) allRead = true;
      return result;
    }
    return { ok: true, json: async () => ({
      notifications: ["primary", "secondary"].map((id) => ({
        id: `notification-${id}`, title: `Example ${id}`, message: "Example changed",
        severity: "info", created_at: "2026-01-01T00:00:00Z", read: allRead,
      })),
      unread_count: allRead ? 0 : 2,
      pagination: { page: 1, page_size: 10, total: 2, total_pages: 1 },
    }) } as Response;
  });
  global.fetch = fetchMock;
  return fetchMock;
}

it("restores unread state and allows a retry when mark all read fails", async () => {
  mockInbox(async (attempt) => attempt === 1
    ? { ok: false, status: 500, json: async () => ({}) } as Response
    : { ok: true, json: async () => ({ success: true }) } as Response);
  render(<NotificationBell enabled />);

  fireEvent.click(await screen.findByRole("button", { name: "2 unread notifications" }));
  fireEvent.click(await screen.findByRole("button", { name: "Mark all read" }));

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Could not mark all notifications as read. Try again.",
  );
  expect(screen.getByText("2 unread")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "2 unread notifications" })).toBeInTheDocument();

  const retry = screen.getByRole("button", { name: "Mark all read" });
  await waitFor(() => expect(retry).toBeEnabled());
  fireEvent.click(retry);

  expect(await screen.findByText("You’re all caught up ✅")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("restores unread state when the mark all read request cannot be sent", async () => {
  mockInbox(async () => {
    throw new Error("Network unavailable");
  });
  render(<NotificationBell enabled />);

  fireEvent.click(await screen.findByRole("button", { name: "2 unread notifications" }));
  fireEvent.click(await screen.findByRole("button", { name: "Mark all read" }));

  expect(await screen.findByRole("alert")).toBeInTheDocument();
  expect(screen.getByText("2 unread")).toBeInTheDocument();
});

it("stays on the selected page when mark all read fails after paging", async () => {
  let failReadAll: () => void = () => undefined;
  const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/notifications/read-all") {
      return new Promise<Response>((resolve) => {
        failReadAll = () => resolve({ ok: false, status: 500, json: async () => ({}) } as Response);
      });
    }
    const page = new URL(url, "http://localhost").searchParams.get("page") === "2" ? 2 : 1;
    return { ok: true, json: async () => ({
      notifications: [{
        id: `notification-page-${page}`, title: `Example page ${page}`, message: "Example changed",
        severity: "info", created_at: "2026-01-01T00:00:00Z", read: false,
      }],
      unread_count: 2,
      pagination: { page, page_size: 10, total: 11, total_pages: 2 },
    }) } as Response;
  });
  global.fetch = fetchMock;
  render(<NotificationBell enabled />);

  fireEvent.click(await screen.findByRole("button", { name: "2 unread notifications" }));
  fireEvent.click(await screen.findByRole("button", { name: "Mark all read" }));
  fireEvent.click(await screen.findByRole("button", { name: /Next/ }));
  expect(await screen.findByText("Example page 2")).toBeInTheDocument();

  failReadAll();

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Could not mark all notifications as read. Try again.",
  );
  await waitFor(() => expect(fetchMock).toHaveBeenLastCalledWith(
    "/api/notifications?page=2&page_size=10",
    expect.anything(),
  ));
  expect(screen.getByText("Example page 2")).toBeInTheDocument();
  expect(screen.queryByText("Example page 1")).not.toBeInTheDocument();
  expect(screen.getByText("2 of 2")).toBeInTheDocument();
});

it("stays on the requested page when mark all read fails while Next is loading", async () => {
  let failReadAll: () => void = () => undefined;
  const pageTwoRequests: Array<() => void> = [];
  const pageResponse = (page: number, title: string) => ({ ok: true, json: async () => ({
    notifications: [{
      id: `notification-${title}`, title, message: "Example changed",
      severity: "info", created_at: "2026-01-01T00:00:00Z", read: false,
    }],
    unread_count: 2,
    pagination: { page, page_size: 10, total: 11, total_pages: 2 },
  }) } as Response);
  const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/notifications/read-all") {
      return new Promise<Response>((resolve) => {
        failReadAll = () => resolve({ ok: false, status: 500, json: async () => ({}) } as Response);
      });
    }
    if (new URL(url, "http://localhost").searchParams.get("page") !== "2") {
      return pageResponse(1, "Example page 1");
    }
    const title = `Example page 2 request ${pageTwoRequests.length + 1}`;
    return new Promise<Response>((resolve) => {
      pageTwoRequests.push(() => resolve(pageResponse(2, title)));
    });
  });
  global.fetch = fetchMock;
  render(<NotificationBell enabled />);

  fireEvent.click(await screen.findByRole("button", { name: "2 unread notifications" }));
  fireEvent.click(await screen.findByRole("button", { name: "Mark all read" }));
  fireEvent.click(await screen.findByRole("button", { name: /Next/ }));
  await waitFor(() => expect(pageTwoRequests).toHaveLength(1));

  failReadAll();

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Could not mark all notifications as read. Try again.",
  );
  // Recovery reloads the requested page 2, not the page shown when Next was clicked.
  await waitFor(() => expect(pageTwoRequests).toHaveLength(2));

  // The Next response resolves first, but recovery superseded it.
  await act(async () => pageTwoRequests[0]());
  expect(screen.queryByText("Example page 2 request 1")).not.toBeInTheDocument();

  await act(async () => pageTwoRequests[1]());
  expect(await screen.findByText("Example page 2 request 2")).toBeInTheDocument();
  expect(screen.queryByText("Example page 2 request 1")).not.toBeInTheDocument();
  expect(screen.queryByText("Example page 1")).not.toBeInTheDocument();
  expect(screen.getByText("2 of 2")).toBeInTheDocument();
  expect(screen.getByRole("alert")).toBeInTheDocument();
});
