/** @jest-environment jsdom */
import { render, screen, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AgentTaskTable } from "../AgentTaskTable";
import type { AutonomousTask } from "../types";

jest.mock("../RunHistory", () => ({
  RunHistory: ({ taskId }: { taskId: string }) => (
    <ul aria-label="Saved runs">
      {Array.from({ length: 50 }, (_, i) => (
        <li key={i}>
          {taskId} run {i + 1}
        </li>
      ))}
    </ul>
  ),
}));

const task: AutonomousTask = {
  id: "task-a",
  name: "Daily report",
  agent: null,
  dynamic_agent_id: "agent-a",
  prompt: "Prepare the daily report.",
  enabled: false,
  trigger: { type: "cron", schedule: "0 9 * * 0-4", timezone: "Europe/London" },
  chat_conversation_id: "saved-chat",
};
const callbacks = {
  onEdit: jest.fn(),
  onToggleEnabled: jest.fn(),
  onDelete: jest.fn(),
  onTrigger: jest.fn(),
};
function show(tasks = [task], busyIds = new Set<string>()) {
  return render(
    <AgentTaskTable
      tasks={tasks}
      busyIds={busyIds}
      latestRuns={{}}
      runHistoryRefreshKey={0}
      {...callbacks}
    />,
  );
}
beforeEach(() => jest.clearAllMocks());

it("shows comparable task columns without mounting history or details inline", () => {
  show();
  expect(
    screen.getAllByRole("columnheader").map((el) => el.textContent),
  ).toEqual(["Task", "Schedule", "Prompt", "Last run", "Status", "Actions"]);
  expect(
    screen.getByText("At 9:00 AM on Mon, Tue, Wed, Thu, and Fri"),
  ).toBeInTheDocument();
  expect(screen.getByText("Timezone: Europe/London")).toBeInTheDocument();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(
    screen.queryByRole("list", { name: "Saved runs" }),
  ).not.toBeInTheDocument();
});

it("opens full task details and returns keyboard focus to the task name", async () => {
  const user = userEvent.setup();
  show();
  const opener = screen.getByRole("button", { name: task.name });
  await user.click(opener);
  const dialog = screen.getByRole("dialog", { name: task.name });
  expect(within(dialog).getByText(task.prompt)).toBeInTheDocument();
  expect(
    within(dialog).getByRole("link", { name: "Open task chat" }),
  ).toHaveAttribute("href", "/chat/saved-chat");
  await user.keyboard("{Escape}");
  await waitFor(() => expect(opener).toHaveFocus());
});

it("opens long history in its own dialog and returns focus to the history trigger", async () => {
  const user = userEvent.setup();
  show();
  const opener = screen.getByRole("button", { name: "Run history" });
  await user.click(opener);
  const dialog = screen.getByRole("dialog");
  expect(
    within(dialog).getByRole("tab", { name: "Run history" }),
  ).toHaveAttribute("aria-selected", "true");
  expect(within(dialog).getAllByRole("listitem")).toHaveLength(50);
  await user.click(within(dialog).getByRole("button", { name: "Close" }));
  await waitFor(() => expect(opener).toHaveFocus());
});

it("allows a paused scheduled task to run once and disables mutations while busy", async () => {
  const user = userEvent.setup();
  show(
    [task, { ...task, id: "task-b", name: "Busy report" }],
    new Set(["task-b"]),
  );
  const rows = screen.getAllByRole("row");
  await user.click(within(rows[1]).getByRole("button", { name: "Run now" }));
  expect(callbacks.onTrigger).toHaveBeenCalledWith(task);
  expect(callbacks.onToggleEnabled).not.toHaveBeenCalled();
  for (const name of ["Edit", "Resume", "Run now", "Delete"])
    expect(within(rows[2]).getByRole("button", { name })).toBeDisabled();
});

it("distinguishes unavailable summaries from a task that has never run", () => {
  const { rerender } = show();
  expect(screen.getByText("No runs yet")).toBeInTheDocument();
  rerender(
    <AgentTaskTable
      tasks={[task]}
      busyIds={new Set()}
      latestRuns={null}
      runHistoryRefreshKey={0}
      {...callbacks}
    />,
  );
  expect(screen.queryByText("No runs yet")).not.toBeInTheDocument();
  expect(screen.getByText("Run status unavailable")).toBeInTheDocument();
});

it("opens the saved Scheduler failure when there is no native run history", async () => {
  const user = userEvent.setup();
  show([
    {
      ...task,
      migration: {
        source: "scheduler",
        schedule_id: task.id,
        migrated_at: "2026-12-01T09:00:00Z",
      },
      last_run: {
        status: "failed",
        started_at: "2026-11-30T09:00:00Z",
        error: "The upstream service was unavailable.",
      },
    },
  ]);
  const opener = screen.getByRole("button", {
    name: `View failed last run for ${task.name}`,
  });
  await user.click(opener);
  const dialog = screen.getByRole("dialog", { name: task.name });
  expect(within(dialog).getByRole("tab", { name: "Details" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(
    within(dialog).getByRole("region", { name: "Last Scheduler run" }),
  ).toHaveTextContent("The upstream service was unavailable.");
  expect(
    within(dialog).queryByRole("list", { name: "Saved runs" }),
  ).not.toBeInTheDocument();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(opener).toHaveFocus());
});

it("opens native history for a failed native run", async () => {
  const user = userEvent.setup();
  render(
    <AgentTaskTable
      tasks={[task]}
      busyIds={new Set()}
      latestRuns={{
        [task.id]: {
          run_id: "run-a",
          task_id: task.id,
          status: "failed",
          started_at: "2026-12-01T09:00:00Z",
        },
      }}
      runHistoryRefreshKey={0}
      {...callbacks}
    />,
  );
  await user.click(
    screen.getByRole("button", {
      name: `View failed last run for ${task.name}`,
    }),
  );
  const dialog = screen.getByRole("dialog");
  expect(
    within(dialog).getByRole("tab", { name: "Run history" }),
  ).toHaveAttribute("aria-selected", "true");
  expect(
    within(dialog).getByRole("list", { name: "Saved runs" }),
  ).toBeInTheDocument();
});

it.each([
  ["apscheduler", "Mon"],
  ["unix", "Sun"],
] as const)("renders %s numeric weekdays correctly", (semantics, day) => {
  show([
    {
      ...task,
      trigger: {
        type: "cron",
        schedule: "0 9 * * 0",
        timezone: "UTC",
        semantics,
      },
    },
  ]);
  expect(screen.getByText(`At 9:00 AM on ${day}`)).toBeInTheDocument();
});
