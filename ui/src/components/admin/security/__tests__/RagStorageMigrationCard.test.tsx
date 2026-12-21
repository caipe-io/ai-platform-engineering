import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

import type { RagStorageMigrationStatus } from "@/types/rag-storage-migration";

import { RagStorageMigrationCard as Card, useRagStorageMigration } from "../RagStorageMigrationCard";

function RagStorageMigrationCard() {
  const migration = useRagStorageMigration();
  return <Card migration={migration} />;
}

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

it("requires a successful drain and external backup confirmation, polls only while running, and shows verified cutover instructions", async () => {
  jest.useFakeTimers();
  mockFetch
    .mockResolvedValueOnce(response({ state: "ready", writes_paused: true, drained: false }))
    .mockResolvedValueOnce(response({ state: "ready", writes_paused: true, drained: true, drain_id: "d".repeat(32) }, 202))
    .mockResolvedValueOnce(response({ state: "running", writes_paused: true, stage: "import" }, 202))
    .mockResolvedValueOnce(response({ state: "verified", writes_paused: true, verified_records: 5 }));

  const { unmount } = render(<RagStorageMigrationCard />);
  const start = await screen.findByRole("button", { name: "Start migration" });
  expect(start).toBeDisabled();
  await act(async () => { await jest.advanceTimersByTimeAsync(4_000); });
  expect(mockFetch).toHaveBeenCalledTimes(1);

  expect(screen.getByRole("checkbox", { name: /readable external backup/ })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Drain legacy RAG" }));
  expect(await screen.findByText(/Drain check passed/)).toBeInTheDocument();
  expect(mockFetch).toHaveBeenNthCalledWith(2, endpoint, expect.objectContaining({ body: JSON.stringify({ action: "drain" }) }));
  expect(start).toBeDisabled();
  fireEvent.click(screen.getByRole("checkbox", { name: /readable external backup/ }));
  expect(start).toBeEnabled();
  fireEvent.click(start);
  expect(await screen.findByText("Copying records into MongoDB.")).toBeInTheDocument();
  expect(mockFetch).toHaveBeenNthCalledWith(3, endpoint, expect.objectContaining({
    method: "POST",
    body: JSON.stringify({ backup_verified: true, drain_id: "d".repeat(32) }),
  }));

  await act(async () => { await jest.advanceTimersByTimeAsync(2_000); });
  expect(screen.getByText(/5 records verified/)).toBeInTheDocument();
  expect(screen.getByText("global.rag.writesPaused=false")).toBeInTheDocument();
  expect(screen.getByText("helm.sh/resource-policy: keep")).toBeInTheDocument();
  expect(screen.getByText("rag-stack.rag-redis.enabled=false")).toBeInTheDocument();
  expect(screen.getByText("caipe-redis")).toBeInTheDocument();
  await act(async () => { await jest.advanceTimersByTimeAsync(4_000); });
  expect(mockFetch).toHaveBeenCalledTimes(4);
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
    .mockResolvedValueOnce(response({ state: "ready", writes_paused: true, drained: true, drain_id: "d".repeat(32) }))
    .mockRejectedValueOnce(new Error("response unavailable"))
    .mockResolvedValueOnce(response({ state: "running", writes_paused: true }))
    .mockResolvedValueOnce(response({ state: "failed", writes_paused: true, failure_code: "interrupted" }));
  const { unmount } = render(<RagStorageMigrationCard />);
  const start = await screen.findByRole("button", { name: "Start migration" });
  fireEvent.click(screen.getByRole("checkbox", { name: /readable external backup/ }));
  fireEvent.click(start);
  expect(await screen.findByText("Migration is running.")).toBeInTheDocument();

  await act(async () => { await jest.advanceTimersByTimeAsync(2_000); });
  expect(screen.getByRole("button", { name: "Retry migration" })).toBeDisabled();
  unmount();
});

it("shows record and list progress, stops the displayed run and requires backup confirmation to resume", async () => {
  const run_id = "a".repeat(32);
  mockFetch.mockResolvedValueOnce(response({
    state: "running", writes_paused: true, stage: "import", run_id,
    progress: { completed: 2, total: 8, entries: 50, size: 70 },
    activity: [{ name: "snapshot", at: "2026-01-02T03:04:05Z" }],
  })).mockResolvedValueOnce(response({ state: "stopped", writes_paused: true, drained: true, drain_id: "d".repeat(32), run_id }, 202))
    .mockResolvedValueOnce(response({ state: "running", stage: "snapshot", writes_paused: true }, 202));
  render(<RagStorageMigrationCard />);
  expect(await screen.findByRole("progressbar")).toHaveAttribute("value", "2");
  expect(screen.getByText("25%")).toBeInTheDocument();
  expect(screen.getByText(/50 of 70 entries/)).toBeInTheDocument();
  fireEvent.click(screen.getByText("Migration activity"));
  expect(screen.getByText("Opening source snapshot")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Stop migration" }));
  const resume = await screen.findByRole("button", { name: "Resume migration" });
  expect(mockFetch.mock.calls[1][1].body).toBe(JSON.stringify({ action: "stop", run_id }));
  expect(resume).toBeDisabled();
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(resume);
  await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(3));
  expect(mockFetch.mock.calls[2][1].body).toBe(JSON.stringify({ backup_verified: true, drain_id: "d".repeat(32) }));
});


it("ignores a poll that completes after the stop response", async () => {
  jest.useFakeTimers();
  const run = { state: "running", writes_paused: true, run_id: "a".repeat(32) } as const;
  let finish!: (response: Response) => void;
  mockFetch.mockResolvedValueOnce(response(run))
    .mockReturnValueOnce(new Promise<Response>((resolve) => { finish = resolve; }))
    .mockResolvedValueOnce(response({ ...run, stopping: true }, 202));
  render(<RagStorageMigrationCard />);
  const stop = await screen.findByRole("button", { name: "Stop migration" });
  await act(async () => { await jest.advanceTimersByTimeAsync(2_000); });
  fireEvent.click(stop);
  expect(await screen.findByText(/Stopping safely/)).toBeDisabled();
  await act(async () => { finish(response(run)); });
  expect(screen.getByText(/Stopping safely/)).toBeDisabled();
});

it("reports rejected stops even when a new run is stopping", async () => {
  const run = { state: "running", writes_paused: true, run_id: "a".repeat(32) } as const;
  mockFetch.mockResolvedValueOnce(response(run))
    .mockRejectedValueOnce(new Error("Rejected"))
    .mockResolvedValueOnce(response({ ...run, run_id: "b".repeat(32), stopping: true }));
  render(<RagStorageMigrationCard />);
  fireEvent.click(await screen.findByRole("button", { name: "Stop migration" }));
  expect(await screen.findByText(/Could not confirm the stop/)).toBeInTheDocument();
});

it("shows indeterminate verification without stale import progress", async () => {
  mockFetch.mockResolvedValueOnce(response({
    state: "running", writes_paused: true, stage: "verify", scanned: 123,
    progress: { completed: 2, total: 2, entries: 0, size: 0 },
  }));
  render(<RagStorageMigrationCard />);
  expect(await screen.findByRole("progressbar", { name: "Verifying MongoDB records" })).not.toHaveAttribute("value");
  expect(screen.getByText(/123 MongoDB documents scanned/)).toBeInTheDocument();
  expect(screen.queryByText("100%")).not.toBeInTheDocument();
});

it("recovers a successful drain after a lost response and invalidates a replaced confirmation", async () => {
  const ready = { state: "ready", writes_paused: true, drained: true, drain_id: "a".repeat(32) } as const;
  mockFetch.mockResolvedValueOnce(response({ state: "ready", writes_paused: true, drained: false }))
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(response(ready))
    .mockResolvedValueOnce(response({ ...ready, drain_id: "b".repeat(32) }));
  render(<RagStorageMigrationCard />);
  fireEvent.click(await screen.findByRole("button", { name: "Drain legacy RAG" }));
  expect(await screen.findByText(/Drain check passed/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("checkbox"));
  expect(screen.getByRole("button", { name: "Start migration" })).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));
  await waitFor(() => expect(screen.getByRole("checkbox")).not.toBeChecked());
  expect(screen.getByRole("button", { name: "Start migration" })).toBeDisabled();
});

it.each(["verified", "live"] as const)("recognizes %s after losing the start response", async (state) => {
  mockFetch.mockResolvedValueOnce(response({ state: "ready", writes_paused: true, drained: true, drain_id: "a".repeat(32) }))
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(response({ state, writes_paused: state === "verified" }));
  render(<RagStorageMigrationCard />);
  fireEvent.click(await screen.findByRole("checkbox"));
  fireEvent.click(screen.getByRole("button", { name: "Start migration" }));
  expect(await screen.findByText(/Retire legacy RAG Redis after validation/)).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});
