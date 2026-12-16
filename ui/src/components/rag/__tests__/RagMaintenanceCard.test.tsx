import { act, fireEvent, render, screen } from "@testing-library/react";

import type { RagMaintenanceStatus } from "@/types/rag-maintenance";

import { RagMaintenanceCard } from "../RagMaintenanceCard";

const endpoint = "/api/admin/rag/maintenance";
const mockFetch = jest.fn();
const originalFetch = global.fetch;

function response(status: RagMaintenanceStatus, code = 200): Response {
  return { ok: true, status: code, json: async () => ({ success: true, data: status }) } as Response;
}

beforeEach(() => {
  mockFetch.mockReset();
  global.fetch = mockFetch;
});

afterEach(() => {
  global.fetch = originalFetch;
  jest.useRealTimers();
});

it("pauses live RAG and shows queued work separately while active work drains", async () => {
  jest.useFakeTimers();
  const live = { paused: false } as const;
  const paused = { paused: true, pause_id: "a".repeat(32), writers: 0, claims: 0, commands: 0, jobs: 1, queued: 2 } as const;
  mockFetch
    .mockResolvedValueOnce(response(live))
    .mockResolvedValueOnce(response(paused))
    .mockResolvedValueOnce(response({ ...paused, jobs: 0 }))
    .mockResolvedValueOnce(response(live));
  render(<RagMaintenanceCard />);
  fireEvent.click(await screen.findByRole("button", { name: "Pause and drain RAG" }));
  expect(mockFetch).toHaveBeenCalledTimes(1);
  expect(screen.getByText(/This pauses all upgraded ingestors/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Confirm pause" }));
  expect(await screen.findByText(/Draining.*active jobs 1/)).toBeInTheDocument();
  await act(async () => { await jest.advanceTimersByTimeAsync(2_000); });
  expect(screen.getByText(/Drained.*queued commands 2/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Resume RAG writes" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm resume" }));
  expect(await screen.findByRole("button", { name: "Pause and drain RAG" })).toBeEnabled();
  expect(mockFetch).toHaveBeenLastCalledWith(endpoint, expect.objectContaining({ body: JSON.stringify({ action: "resume", pause_id: paused.pause_id }) }));
});

it("polls a drained pause and hides stale state when status is unavailable", async () => {
  jest.useFakeTimers();
  const maintenance = { paused: true, pause_id: "b".repeat(32), commands: 0, writers: 0, claims: 0, jobs: 0, queued: 0 } as const;
  mockFetch.mockResolvedValueOnce(response(maintenance))
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(response({ paused: false }));
  render(<RagMaintenanceCard />);
  expect(await screen.findByText(/Drained/)).toBeInTheDocument();
  await act(async () => { await jest.advanceTimersByTimeAsync(2_000); });
  expect(screen.queryByText(/Drained/)).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Resume RAG writes" })).toBeDisabled();
  await act(async () => { await jest.advanceTimersByTimeAsync(2_000); });
  expect(screen.getByRole("button", { name: "Pause and drain RAG" })).toBeEnabled();
});

it("closes a stale confirmation when a newer pause appears", async () => {
  jest.useFakeTimers();
  const pause = { paused: true, pause_id: "a".repeat(32), commands: 0, writers: 0, claims: 0, jobs: 0, queued: 0 } as const;
  mockFetch.mockResolvedValueOnce(response(pause)).mockResolvedValueOnce(response({ ...pause, pause_id: "b".repeat(32) }));
  render(<RagMaintenanceCard />);
  fireEvent.click(await screen.findByRole("button", { name: "Resume RAG writes" }));
  expect(screen.getByRole("button", { name: "Confirm resume" })).toBeInTheDocument();
  await act(async () => { await jest.advanceTimersByTimeAsync(2_000); });
  expect(screen.queryByRole("button", { name: "Confirm resume" })).not.toBeInTheDocument();
  expect(mockFetch.mock.calls.every(([, options]) => options.method !== "POST")).toBe(true);
});

it("offers a retry after an initial outage without offering a mutation", async () => {
  mockFetch.mockResolvedValueOnce({ ok: false, status: 503 })
    .mockResolvedValueOnce(response({ paused: false }));
  render(<RagMaintenanceCard />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not check");
  expect(screen.queryByRole("button", { name: "Pause and drain RAG" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));
  expect(await screen.findByRole("button", { name: "Pause and drain RAG" })).toBeEnabled();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it.each([401, 403, 404, 409])("hides the card on status %i", async (status) => {
  mockFetch.mockResolvedValueOnce({ ok: false, status });
  await act(async () => { render(<RagMaintenanceCard />); });
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
});

it("explains an invalid RAG endpoint without exposing server details", async () => {
  mockFetch.mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({ code: "RAG_ADMIN_TRANSPORT", error: "secret" }) });
  render(<RagMaintenanceCard />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Configure HTTPS for RAG administration");
  expect(screen.queryByText(/secret/)).not.toBeInTheDocument();
});
