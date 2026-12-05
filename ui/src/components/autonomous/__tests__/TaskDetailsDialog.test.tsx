/** @jest-environment jsdom */
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TaskDetailsDialog } from "../TaskDetailsDialog";
import type { AutonomousTask } from "../types";

const mockListDelayedRuns = jest.fn();
const mockListScheduledChats = jest.fn();
const mockScheduleOneOff = jest.fn();
const mockRestoreVersion = jest.fn();
const mockRunHistory = jest.fn();
jest.mock("../RunHistory", () => ({
  RunHistory: (props: unknown) => {
    mockRunHistory(props);
    return <p>Recent executions</p>;
  },
}));
jest.mock("../api", () => ({
  autonomousApi: {
    listDelayedRuns: (...args: unknown[]) => mockListDelayedRuns(...args),
    listScheduledChats: (...args: unknown[]) => mockListScheduledChats(...args),
    scheduleOneOff: (...args: unknown[]) => mockScheduleOneOff(...args),
    restoreVersion: (...args: unknown[]) => mockRestoreVersion(...args),
  },
}));
const task: AutonomousTask = {
  id: "task-example",
  name: "Daily report",
  prompt: "Read status",
  agent: null,
  dynamic_agent_id: "agent-example",
  enabled: false,
  attributes: { project: "example" },
  trigger: {
    type: "cron",
    schedule: "0 9 * * *",
    timezone: "Europe/London",
    semantics: "unix",
  },
  migration: {
    source: "scheduler",
    schedule_id: "task-example",
    migrated_at: "2026-11-30T09:00:00Z",
  },
  versions: [
    {
      version: 1,
      superseded_at: "2026-11-30T09:00:00Z",
      changed_fields: ["prompt"],
      definition: { prompt: "Earlier prompt" },
    },
  ],
};
const props = {
  task,
  view: "details" as const,
  refreshKey: 0,
  onClose: jest.fn(),
  onCloseAutoFocus: jest.fn(),
  onChange: jest.fn(),
};

beforeEach(() => {
  jest.clearAllMocks();
  mockListDelayedRuns.mockResolvedValue({ items: [] });
  mockListScheduledChats.mockResolvedValue([]);
  mockScheduleOneOff.mockResolvedValue({ one_off_run_id: "run-example" });
  mockRestoreVersion.mockResolvedValue(task);
});

it("does not mount or fetch histories before the modal opens, or while only details are selected", () => {
  const { rerender } = render(
    <TaskDetailsDialog {...props} task={undefined} />,
  );
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  rerender(<TaskDetailsDialog {...props} />);
  expect(screen.getByRole("dialog", { name: task.name })).toHaveTextContent(
    "Europe/London",
  );
  expect(mockListDelayedRuns).not.toHaveBeenCalled();
  expect(mockListScheduledChats).not.toHaveBeenCalled();
  expect(mockRunHistory).not.toHaveBeenCalled();
});

it("keeps a long previous-chat history inside the scrollable modal and loads it only when selected", async () => {
  const user = userEvent.setup();
  mockListScheduledChats.mockResolvedValue(
    Array.from({ length: 49 }, (_, i) => ({
      id: `chat-${i}`,
      title: `Scheduled report ${i + 1}`,
      created_at: "2026-11-30T09:00:00Z",
    })),
  );
  render(<TaskDetailsDialog {...props} />);
  await user.click(screen.getByRole("tab", { name: "Previous chats" }));
  const dialog = screen.getByRole("dialog");
  expect(
    await within(dialog).findByRole("link", { name: "Scheduled report 49" }),
  ).toHaveAttribute("href", "/chat/chat-48");
  expect(within(dialog).getAllByRole("link")).toHaveLength(49);
  expect(dialog).toHaveClass("max-h-[85dvh]", "overflow-hidden");
  expect(within(dialog).getByTestId("task-details-scroll")).toHaveClass(
    "min-h-0",
    "overflow-y-auto",
  );
  expect(mockListScheduledChats).toHaveBeenCalledWith(task.id);
  expect(mockListDelayedRuns).not.toHaveBeenCalled();
});

it("schedules a one-off on a paused task from the modal without changing the recurring trigger", async () => {
  const user = userEvent.setup();
  render(<TaskDetailsDialog {...props} view="one-offs" />);
  fireEvent.change(screen.getByLabelText(/Run at/), {
    target: { value: "2026-12-01T10:30" },
  });
  fireEvent.change(screen.getByLabelText("Reason (optional)"), {
    target: { value: "Upstream ready" },
  });
  await user.click(
    screen.getByRole("button", { name: "Schedule one-off run" }),
  );
  await waitFor(() =>
    expect(mockScheduleOneOff).toHaveBeenCalledWith(task.id, {
      run_at: new Date("2026-12-01T10:30").toISOString(),
      reason: "Upstream ready",
    }),
  );
  expect(props.onChange).toHaveBeenCalled();
});

it("shows version changes and restores the selected saved version", async () => {
  const user = userEvent.setup();
  render(<TaskDetailsDialog {...props} view="versions" />);
  const table = screen.getByRole("table", { name: "Changes after version 1" });
  expect(table).toHaveTextContent("Earlier prompt");
  expect(table).toHaveTextContent("Read status");
  await user.click(screen.getByRole("button", { name: "Restore version 1" }));
  await waitFor(() =>
    expect(mockRestoreVersion).toHaveBeenCalledWith(task.id, 1),
  );
  expect(mockListDelayedRuns).not.toHaveBeenCalled();
});

it("retains one-off results and context inside the one-off tab", async () => {
  const user = userEvent.setup();
  mockListDelayedRuns.mockResolvedValue({
    items: [
      {
        one_off_run_id: "previous-run",
        run_at: "2026-11-30T09:00:00Z",
        status: "failed",
        http_status: 503,
        job_name: "previous-runner",
        metadata: { source: "report" },
      },
    ],
  });
  render(<TaskDetailsDialog {...props} view="one-offs" />);
  expect(await screen.findByText("HTTP 503")).toBeInTheDocument();
  await user.click(screen.getByText("Run details", { exact: true }));
  expect(
    screen.getByText("Previous runner job: previous-runner"),
  ).toBeInTheDocument();
  expect(screen.getByText(/"source": "report"/)).toBeInTheDocument();
});

it("mounts native execution history only in the Run history tab", async () => {
  const user = userEvent.setup();
  render(<TaskDetailsDialog {...props} />);
  await user.click(screen.getByRole("tab", { name: "Run history" }));
  expect(screen.getByText("Recent executions")).toBeInTheDocument();
  expect(mockRunHistory).toHaveBeenCalledWith(
    expect.objectContaining({ taskId: task.id, allowFollowUp: true }),
  );
});

it("returns keyboard focus to the task row after closing its modal", async () => {
  const user = userEvent.setup();
  const { AgentTaskTable } = await import("../AgentTaskTable");
  render(
    <AgentTaskTable
      latestRuns={{}}
      onToggleEnabled={jest.fn()}
      tasks={[task]}
      busyIds={new Set()}
      runHistoryRefreshKey={0}
      onEdit={jest.fn()}
      onDelete={jest.fn()}
      onTrigger={jest.fn()}
    />,
  );
  const trigger = screen.getByRole("button", { name: task.name, exact: true });
  await user.click(trigger);
  expect(screen.getByRole("dialog", { name: task.name })).toBeInTheDocument();
  await user.keyboard("{Escape}");
  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );
  await waitFor(() => expect(trigger).toHaveFocus());
});
