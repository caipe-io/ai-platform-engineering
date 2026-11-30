import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

import type { RagStorageMigrationStatus } from "@/types/rag-storage-migration";

import { RagStorageMigrationCard } from "../RagStorageMigrationCard";

const endpoint = "/api/admin/rebac/migrations/rag-storage";
const mockFetch = jest.fn();
const originalFetch = global.fetch;

function response(status: RagStorageMigrationStatus, code = 200): Response {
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

it("hides the optional migration for a new MongoDB installation", async () => {
  mockFetch.mockResolvedValue(response({ state: "not_needed", writes_paused: false }));
  await act(async () => { render(<RagStorageMigrationCard />); });
  expect(screen.queryByText("RAG storage migration")).not.toBeInTheDocument();
  expect(mockFetch).toHaveBeenCalledTimes(1);
});

it("offers no apply action while RAG writes are active", async () => {
  mockFetch.mockResolvedValue(response({ state: "blocked", reason: "writes_not_paused", writes_paused: false }));
  render(<RagStorageMigrationCard />);
  expect(await screen.findByText(/global.rag.writesPaused=true/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Start migration" })).not.toBeInTheDocument();
});

it("requires both confirmations, polls only while running, and shows verified cutover instructions", async () => {
  jest.useFakeTimers();
  mockFetch
    .mockResolvedValueOnce(response({ state: "ready", writes_paused: true }))
    .mockResolvedValueOnce(response({ state: "running", writes_paused: true, stage: "import" }, 202))
    .mockResolvedValueOnce(response({ state: "verified", writes_paused: true, verified_records: 5 }));

  const { unmount } = render(<RagStorageMigrationCard />);
  const start = await screen.findByRole("button", { name: "Start migration" });
  expect(start).toBeDisabled();
  await act(async () => { await jest.advanceTimersByTimeAsync(4_000); });
  expect(mockFetch).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole("checkbox", { name: /stopped all legacy RAG writers/ }));
  expect(start).toBeDisabled();
  fireEvent.click(screen.getByRole("checkbox", { name: /readable external backup/ }));
  expect(start).toBeEnabled();
  fireEvent.click(start);
  expect(await screen.findByText("Copying records into MongoDB.")).toBeInTheDocument();
  expect(mockFetch).toHaveBeenNthCalledWith(2, endpoint, expect.objectContaining({
    method: "POST",
    body: JSON.stringify({ legacy_writers_stopped: true, backup_verified: true }),
  }));

  await act(async () => { await jest.advanceTimersByTimeAsync(2_000); });
  expect(screen.getByText(/5 records verified/)).toBeInTheDocument();
  expect(screen.getByText("global.rag.writesPaused=false")).toBeInTheDocument();
  expect(screen.getByText("helm.sh/resource-policy: keep")).toBeInTheDocument();
  expect(screen.getByText("rag-stack.rag-redis.enabled=false")).toBeInTheDocument();
  expect(screen.getByText("caipe-redis")).toBeInTheDocument();
  await act(async () => { await jest.advanceTimersByTimeAsync(4_000); });
  expect(mockFetch).toHaveBeenCalledTimes(3);
  unmount();
});

it("restores running progress from the server and keeps polling after a transient status error", async () => {
  jest.useFakeTimers();
  mockFetch
    .mockResolvedValueOnce(response({ state: "running", writes_paused: true, stage: "verify" }))
    .mockRejectedValueOnce(new Error("unavailable"))
    .mockResolvedValueOnce(response({ state: "live", writes_paused: false, verified_records: 5 }));
  const { unmount } = render(<RagStorageMigrationCard />);
  expect(await screen.findByText("Verifying the copied data.")).toBeInTheDocument();
  await act(async () => { await jest.advanceTimersByTimeAsync(2_000); });
  expect(screen.getByText("Could not check the RAG migration status.")).toBeInTheDocument();
  await act(async () => { await jest.advanceTimersByTimeAsync(2_000); });
  expect(screen.getByText(/RAG is using the migrated MongoDB data/)).toBeInTheDocument();
  expect(screen.queryByText("global.rag.writesPaused=false")).not.toBeInTheDocument();
  expect(mockFetch.mock.calls.every(([, options]) => options.method !== "POST")).toBe(true);
  unmount();
});

it("allows a status refresh after an unavailable RAG server recovers", async () => {
  mockFetch
    .mockRejectedValueOnce(new Error("unavailable"))
    .mockResolvedValueOnce(response({ state: "failed", writes_paused: true, failure_code: "interrupted" }));
  render(<RagStorageMigrationCard />);
  expect(await screen.findByText("Could not check the RAG migration status.")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));
  expect(await screen.findByText(/migration was interrupted/)).toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole("button", { name: "Retry migration" })).toBeDisabled());
});

it("requires fresh confirmations when an accepted attempt loses its HTTP response and later fails", async () => {
  jest.useFakeTimers();
  mockFetch
    .mockResolvedValueOnce(response({ state: "ready", writes_paused: true }))
    .mockRejectedValueOnce(new Error("response unavailable"))
    .mockResolvedValueOnce(response({ state: "running", writes_paused: true }))
    .mockResolvedValueOnce(response({ state: "failed", writes_paused: true, failure_code: "interrupted" }));
  const { unmount } = render(<RagStorageMigrationCard />);
  const start = await screen.findByRole("button", { name: "Start migration" });
  fireEvent.click(screen.getByRole("checkbox", { name: /stopped all legacy RAG writers/ }));
  fireEvent.click(screen.getByRole("checkbox", { name: /readable external backup/ }));
  fireEvent.click(start);
  expect(await screen.findByText("Migration is running.")).toBeInTheDocument();

  await act(async () => { await jest.advanceTimersByTimeAsync(2_000); });
  expect(screen.getByRole("button", { name: "Retry migration" })).toBeDisabled();
  unmount();
});
