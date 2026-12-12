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

it("keeps the inbox updating when polls respond slower than the poll interval", async () => {
  let poll: () => void = () => undefined;
  const setIntervalSpy = jest.spyOn(window, "setInterval").mockImplementation(((
    handler: () => void,
    timeout?: number,
  ) => {
    if (timeout === 30_000) poll = handler;
    return 1;
  }) as typeof window.setInterval);
  const pageRequests: Array<{ url: string; resolve: (title: string) => void }> = [];
  const fetchMock = jest.fn((input: RequestInfo | URL) => new Promise<Response>((resolve) => {
    const url = String(input);
    const page = new URL(url, "http://localhost").searchParams.get("page") === "2" ? 2 : 1;
    pageRequests.push({ url, resolve: (title) => resolve({ ok: true, json: async () => ({
      notifications: [{
        id: `notification-${title}`, title, message: "Example changed",
        severity: "info", created_at: "2026-01-01T00:00:00Z", read: false,
      }],
      unread_count: 1,
      pagination: { page, page_size: 10, total: 11, total_pages: 2 },
    }) } as Response) });
  }));
  global.fetch = fetchMock as typeof fetch;

  try {
    render(<NotificationBell enabled />);
    await act(async () => pageRequests[0].resolve("Example version 1"));
    fireEvent.click(await screen.findByRole("button", { name: "1 unread notifications" }));
    await act(async () => pageRequests[1].resolve("Example version 1"));
    const next = await screen.findByRole("button", { name: /Next/ });
    await waitFor(() => expect(next).toBeEnabled());

    // The first poll never settles and the second outlasts the next tick.
    act(() => poll());
    act(() => poll());
    act(() => poll());
    expect(pageRequests).toHaveLength(5);
    expect(pageRequests[3].url).toBe("/api/notifications?page=1&page_size=10");

    await act(async () => pageRequests[3].resolve("Example version 2"));
    expect(await screen.findByText("Example version 2")).toBeInTheDocument();
    await act(async () => pageRequests[4].resolve("Example version 3"));
    expect(await screen.findByText("Example version 3")).toBeInTheDocument();
    expect(next).toBeEnabled();

    // Explicit navigation still wins over a poll that is still pending.
    act(() => poll());
    fireEvent.click(next);
    expect(pageRequests).toHaveLength(7);
    expect(pageRequests[6].url).toBe("/api/notifications?page=2&page_size=10");
    await act(async () => pageRequests[5].resolve("Example stale poll"));
    expect(screen.queryByText("Example stale poll")).not.toBeInTheDocument();
    await act(async () => pageRequests[6].resolve("Example page 2"));
    expect(await screen.findByText("Example page 2")).toBeInTheDocument();
    expect(screen.getByText("2 of 2")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Previous/ })).toBeEnabled();
  } finally {
    setIntervalSpy.mockRestore();
  }
});

it("restores unread state when reconciliation also fails while Next is loading", async () => {
  let failReadAll: () => void = () => undefined;
  const pageTwoRequests: Array<() => void> = [];
  const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/notifications/read-all") {
      return new Promise<Response>((resolve) => {
        failReadAll = () => resolve({ ok: false, status: 500, json: async () => ({}) } as Response);
      });
    }
    if (new URL(url, "http://localhost").searchParams.get("page") === "2") {
      return new Promise<Response>((resolve) => {
        pageTwoRequests.push(() => resolve({ ok: false, status: 503, json: async () => ({}) } as Response));
      });
    }
    return { ok: true, json: async () => ({
      notifications: [{
        id: "notification-page-1", title: "Example page 1", message: "Example changed",
        severity: "info", created_at: "2026-01-01T00:00:00Z", read: false,
      }],
      unread_count: 2,
      pagination: { page: 1, page_size: 10, total: 11, total_pages: 2 },
    }) } as Response;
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
  await waitFor(() => expect(pageTwoRequests).toHaveLength(2));
  await act(async () => pageTwoRequests[1]());
  await act(async () => pageTwoRequests[0]());

  expect(screen.getByText("2 unread")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "2 unread notifications" })).toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole("button", { name: "Mark all read" })).toBeEnabled());
  expect(screen.getByText("Example page 1")).toBeInTheDocument();
});

it("keeps polling the page the server returned after clamping", async () => {
  let poll: () => void = () => undefined;
  const setIntervalSpy = jest.spyOn(window, "setInterval").mockImplementation(((
    handler: () => void,
    timeout?: number,
  ) => {
    if (timeout === 30_000) poll = handler;
    return 1;
  }) as typeof window.setInterval);
  let total = 11;
  const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const requested = Number(new URL(url, "http://localhost").searchParams.get("page"));
    const totalPages = Math.ceil(total / 10);
    const page = Math.min(requested, totalPages);
    return { ok: true, json: async () => ({
      notifications: [{
        id: `notification-page-${page}`, title: `Example page ${page}`, message: "Example changed",
        severity: "info", created_at: "2026-01-01T00:00:00Z", read: false,
      }],
      unread_count: 1,
      pagination: { page, page_size: 10, total, total_pages: totalPages },
    }) } as Response;
  });
  global.fetch = fetchMock;

  try {
    render(<NotificationBell enabled />);
    fireEvent.click(await screen.findByRole("button", { name: "1 unread notifications" }));
    const next = await screen.findByRole("button", { name: /Next/ });
    await waitFor(() => expect(next).toBeEnabled());
    fireEvent.click(next);
    expect(await screen.findByText("Example page 2")).toBeInTheDocument();
    expect(screen.getByText("2 of 2")).toBeInTheDocument();

    // Page 2 disappears, so the server clamps the poll to page 1.
    total = 10;
    await act(async () => poll());
    expect(await screen.findByText("Example page 1")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/notifications?page=2&page_size=10",
      expect.anything(),
    );

    // A new notification brings page 2 back; the poll stays on page 1.
    total = 11;
    await act(async () => poll());
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/notifications?page=1&page_size=10",
      expect.anything(),
    );
    expect(await screen.findByText("1 of 2")).toBeInTheDocument();
    expect(screen.getByText("Example page 1")).toBeInTheDocument();
    expect(screen.queryByText("Example page 2")).not.toBeInTheDocument();
  } finally {
    setIntervalSpy.mockRestore();
  }
});

it("ignores an older poll that resolves after a newer poll was clamped", async () => {
  let poll: () => void = () => undefined;
  const setIntervalSpy = jest.spyOn(window, "setInterval").mockImplementation(((
    handler: () => void,
    timeout?: number,
  ) => {
    if (timeout === 30_000) poll = handler;
    return 1;
  }) as typeof window.setInterval);
  const pageRequests: Array<{ url: string; resolve: (page: number, total: number) => void }> = [];
  const fetchMock = jest.fn((input: RequestInfo | URL) => new Promise<Response>((resolve) => {
    pageRequests.push({ url: String(input), resolve: (page, total) => resolve({ ok: true, json: async () => ({
      notifications: [{
        id: `notification-page-${page}`, title: `Example page ${page}`, message: "Example changed",
        severity: "info", created_at: "2026-01-01T00:00:00Z", read: false,
      }],
      unread_count: 1,
      pagination: { page, page_size: 10, total, total_pages: Math.ceil(total / 10) },
    }) } as Response) });
  }));
  global.fetch = fetchMock as typeof fetch;

  try {
    render(<NotificationBell enabled />);
    await act(async () => pageRequests[0].resolve(1, 11));
    fireEvent.click(await screen.findByRole("button", { name: "1 unread notifications" }));
    await act(async () => pageRequests[1].resolve(1, 11));
    const next = await screen.findByRole("button", { name: /Next/ });
    await waitFor(() => expect(next).toBeEnabled());
    fireEvent.click(next);
    await act(async () => pageRequests[2].resolve(2, 11));
    expect(await screen.findByText("Example page 2")).toBeInTheDocument();

    // Two page-2 polls overlap. The newer one sees page 2 gone and is
    // clamped to page 1; the older one then returns stale page-2 data.
    act(() => poll());
    act(() => poll());
    expect(pageRequests).toHaveLength(5);
    expect(pageRequests[3].url).toBe("/api/notifications?page=2&page_size=10");
    expect(pageRequests[4].url).toBe("/api/notifications?page=2&page_size=10");
    await act(async () => pageRequests[4].resolve(1, 10));
    expect(await screen.findByText("Example page 1")).toBeInTheDocument();
    await act(async () => pageRequests[3].resolve(2, 11));
    expect(screen.getByText("Example page 1")).toBeInTheDocument();
    expect(screen.queryByText("Example page 2")).not.toBeInTheDocument();

    // Page 2 comes back, but the next poll stays on the clamped page.
    act(() => poll());
    expect(pageRequests).toHaveLength(6);
    expect(pageRequests[5].url).toBe("/api/notifications?page=1&page_size=10");
    await act(async () => pageRequests[5].resolve(1, 11));
    expect(await screen.findByText("1 of 2")).toBeInTheDocument();
    expect(screen.getByText("Example page 1")).toBeInTheDocument();
  } finally {
    setIntervalSpy.mockRestore();
  }
});
