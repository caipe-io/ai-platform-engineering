/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { TaskScheduleDetails } from "../TaskScheduleDetails";
import type { AutonomousTask } from "../types";

const mockListDelayedRuns = jest.fn();
const mockScheduleOneOff = jest.fn();
const mockRestoreVersion = jest.fn();
jest.mock("../api", () => ({ autonomousApi: {
  listDelayedRuns: (...args: unknown[]) => mockListDelayedRuns(...args),
  scheduleOneOff: (...args: unknown[]) => mockScheduleOneOff(...args),
  restoreVersion: (...args: unknown[]) => mockRestoreVersion(...args),
} }));

const task: AutonomousTask = {
  id: "task-example", name: "Daily report", prompt: "Read status", agent: null,
  dynamic_agent_id: "agent-example", enabled: false,
  attributes: { project: "example" }, trigger: { type: "cron", schedule: "0 9 * * *" },
  versions: [{ version: 1, superseded_at: "2026-11-30T09:00:00Z", changed_fields: ["prompt"], definition: { prompt: "Earlier prompt" } }],
};

beforeEach(() => {
  jest.clearAllMocks();
  mockListDelayedRuns.mockResolvedValue({ items: [] });
  mockScheduleOneOff.mockResolvedValue({ one_off_run_id: "run-example" });
  mockRestoreVersion.mockResolvedValue(task);
});

it("schedules an explicit one-off on a paused parent without changing its recurring trigger", async () => {
  const onChange = jest.fn();
  render(<TaskScheduleDetails task={task} onChange={onChange} />);
  expect(screen.getByText("project:")).toBeInTheDocument();
  fireEvent.click(screen.getByText("One-off runs (0)"));
  fireEvent.change(screen.getByLabelText(/Run at/), { target: { value: "2026-12-01T10:30" } });
  fireEvent.change(screen.getByLabelText("Reason (optional)"), { target: { value: "Upstream ready" } });
  fireEvent.click(screen.getByRole("button", { name: "Schedule one-off run" }));
  await waitFor(() => expect(mockScheduleOneOff).toHaveBeenCalledWith(task.id, {
    run_at: new Date("2026-12-01T10:30").toISOString(), reason: "Upstream ready",
  }));
  expect(onChange).toHaveBeenCalled();
});

it("restores a saved version through the server and refreshes task state", async () => {
  const onChange = jest.fn();
  render(<TaskScheduleDetails task={task} onChange={onChange} />);
  fireEvent.click(screen.getByText("Version history (1)"));
  fireEvent.click(screen.getByRole("button", { name: "Restore version 1" }));
  await waitFor(() => expect(mockRestoreVersion).toHaveBeenCalledWith(task.id, 1));
  await waitFor(() => expect(onChange).toHaveBeenCalled());
});

it("shows schedule timezone, changes and retained one-off context", async () => {
  mockListDelayedRuns.mockResolvedValue({ items: [{
    one_off_run_id: "previous-run", run_at: "2026-11-30T09:00:00Z", status: "failed",
    http_status: 503, job_name: "previous-runner", metadata: { source: "report" },
  }] });
  render(<TaskScheduleDetails task={{ ...task, trigger: { type: "cron", schedule: "0 9 * * *", timezone: "Europe/London", semantics: "unix" } }} onChange={jest.fn()} />);
  expect(screen.getByText("Europe/London")).toBeInTheDocument();
  fireEvent.click(screen.getByText("Version history (1)"));
  expect(screen.getByRole("table", { name: "Changes after version 1" })).toHaveTextContent("Earlier prompt");
  expect(screen.getByRole("table", { name: "Changes after version 1" })).toHaveTextContent("Read status");
  expect(await screen.findByText("HTTP 503")).toBeInTheDocument();
  expect(screen.getByText("Previous runner job: previous-runner")).toBeInTheDocument();
  expect(screen.getByText(/"source": "report"/)).toBeInTheDocument();
});
