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
  jest.useRealTimers();
  mockHasUnsavedChanges = false;
  mockRequestNavigation.mockClear();
});

function notificationPage(page: number, unread: number, title = `Page ${page} update`) {
  return {
    ok: true,
    json: async () => ({
      notifications: [{
        id: `notification-${page}`,
        title,
        message: "Example update",
        severity: "info",
        created_at: "2026-01-01T00:00:00Z",
        read: true,
      }],
      unread_count: unread,
      pagination: { page, page_size: 10, total: 11, total_pages: 2 },
    }),
  };
}

async function openSecondPage() {
  fireEvent.click(await screen.findByRole("button", { name: "1 unread notifications" }));
  const next = screen.getByRole("button", { name: "Next" });
  await waitFor(() => expect(next).toBeEnabled());
  fireEvent.click(next);
  await screen.findByText("2 of 2");
}

async function renderSecondPage() {
  const fetchMock = jest.fn(async (url) =>
    notificationPage(String(url).includes("?page=2&") ? 2 : 1, 1));
  global.fetch = fetchMock as jest.Mock;
  render(<NotificationBell enabled />);
  await openSecondPage();
  return fetchMock;
}

function dispatchRefresh() {
  window.dispatchEvent(new Event("in-app-notifications:refresh"));
}

const refreshTriggers = [
  ["refresh event", dispatchRefresh],
  ["poll", () => jest.advanceTimersByTime(30_000)],
] as const;

it.each(refreshTriggers)("updates unread count on page 2 after a %s", async (_trigger, refresh) => {
  jest.useFakeTimers();
  let unread = 1;
  global.fetch = jest.fn(async (url) =>
    notificationPage(String(url).includes("?page=2&") ? 2 : 1, unread)) as jest.Mock;
  render(<NotificationBell enabled />);
  await openSecondPage();

  unread = 3;
  await act(async () => { refresh(); });

  expect(screen.getByRole("button", { name: "3 unread notifications" })).toBeInTheDocument();
  expect(screen.getByText("3 unread")).toBeInTheDocument();
  expect(screen.getByText("2 of 2")).toBeInTheDocument();
  expect(screen.getByText("Page 2 update")).toBeInTheDocument();
});

it.each(refreshTriggers)("ignores a stale %s after selecting another page", async (_trigger, refresh) => {
  jest.useFakeTimers();
  const background = Promise.withResolvers<ReturnType<typeof notificationPage>>();
  const selection = Promise.withResolvers<ReturnType<typeof notificationPage>>();
  const fetchMock = await renderSecondPage();

  fetchMock.mockImplementationOnce(() => background.promise);
  act(() => { refresh(); });
  const signal = jest.mocked(global.fetch).mock.calls.at(-1)?.[1]?.signal;
  const previous = screen.getByRole("button", { name: "Previous" });
  expect(previous).toBeEnabled();
  fetchMock.mockImplementationOnce(() => selection.promise);
  fireEvent.click(previous);
  expect(signal?.aborted).toBe(true);

  const requests = fetchMock.mock.calls.length;
  act(() => { refresh(); });
  expect(fetchMock).toHaveBeenCalledTimes(requests);

  await act(async () => { selection.resolve(notificationPage(1, 2)); });
  await screen.findByText("1 of 2");

  await act(async () => { background.resolve(notificationPage(2, 1, "Stale update")); });
  expect(screen.getByText("1 of 2")).toBeInTheDocument();
  expect(screen.getByText("Page 1 update")).toBeInTheDocument();
  expect(screen.getByText("2 unread")).toBeInTheDocument();
  expect(screen.queryByText("Stale update")).not.toBeInTheDocument();
});

it("releases pagination and resumes polling after a stalled page selection", async () => {
  jest.useFakeTimers();
  const selection = Promise.withResolvers<ReturnType<typeof notificationPage>>();
  const fetchMock = await renderSecondPage();

  fetchMock.mockImplementationOnce(() => selection.promise);
  const previous = screen.getByRole("button", { name: "Previous" });
  fireEvent.click(previous);
  const signal = jest.mocked(global.fetch).mock.calls.at(-1)?.[1]?.signal;
  expect(previous).toBeDisabled();

  act(() => { jest.advanceTimersByTime(45_000); });
  expect(signal?.aborted).toBe(true);
  expect(previous).toBeEnabled();

  fetchMock.mockResolvedValueOnce(notificationPage(2, 3));
  await act(async () => { jest.advanceTimersByTime(15_000); });
  await act(async () => { selection.resolve(notificationPage(1, 1)); });
  expect(screen.getByText("2 of 2")).toBeInTheDocument();
  expect(screen.getByText("3 unread")).toBeInTheDocument();
});

it("lets a slow page 2 refresh finish across another poll and refresh event", async () => {
  jest.useFakeTimers();
  const background = Promise.withResolvers<ReturnType<typeof notificationPage>>();
  const fetchMock = await renderSecondPage();

  fetchMock.mockClear().mockImplementationOnce(() => background.promise);
  act(() => { jest.advanceTimersByTime(30_000); });
  act(() => {
    jest.advanceTimersByTime(35_000);
    dispatchRefresh();
  });
  expect(fetchMock).toHaveBeenCalledTimes(1);

  await act(async () => { background.resolve(notificationPage(2, 3, "Updated row")); });
  expect(screen.getByText("Updated row")).toBeInTheDocument();
  expect(screen.getByText("2 of 2")).toBeInTheDocument();
  expect(screen.getByText("3 unread")).toBeInTheDocument();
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
