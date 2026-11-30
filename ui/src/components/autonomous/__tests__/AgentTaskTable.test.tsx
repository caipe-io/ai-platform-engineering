/** @jest-environment jsdom */
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AgentTaskTable } from "../AgentTaskTable";
import type { AutonomousTask } from "../types";

jest.mock("../TaskDetailsDialog", () => ({
  TaskDetailsDialog: ({
    task,
    initialTab,
    onOpenChange,
  }: {
    task: AutonomousTask;
    initialTab: string;
    onOpenChange: (open: boolean) => void;
  }) => (
    <div role="dialog" aria-label={task.name}>
      <span>{initialTab}</span>
      <button onClick={() => onOpenChange(false)}>Close</button>
    </div>
  ),
}));

const task = (
  id: string,
  name: string,
  extra: Partial<AutonomousTask> = {},
): AutonomousTask => ({
  id,
  name,
  prompt: "Read service status",
  agent: null,
  enabled: true,
  trigger: {
    type: "cron",
    schedule: "0 9 * * *",
    timezone: "Europe/London",
    semantics: "unix",
  },
  ...extra,
});
const alpha = task("task-alpha", "Daily report");
const beta = task("task-beta", "Weekly review", {
  enabled: false,
  active_one_off_count: 2,
});
const base = {
  tasks: [alpha, beta],
  busyIds: new Set<string>(),
  runHistoryRefreshKey: 0,
  onEdit: jest.fn(),
  onDelete: jest.fn(),
  onTrigger: jest.fn(),
  onToggle: jest.fn(),
  onChat: jest.fn(),
};

beforeEach(() => jest.clearAllMocks());

it("shows schedule, prompt, status and actions in a table without expanding task rows", () => {
  render(<AgentTaskTable {...base} />);
  expect(
    screen.getAllByRole("columnheader").map((el) => el.textContent),
  ).toEqual(["Task", "Schedule", "Prompt", "Last run", "Status", "Actions"]);
  expect(screen.getAllByRole("row")).toHaveLength(3);
  expect(screen.getAllByText("Timezone: Europe/London")).toHaveLength(2);
  expect(screen.getByText("One-off runs (2 active)")).toBeInTheDocument();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("opens a task's details in a modal and returns to the unchanged table on close", async () => {
  const user = userEvent.setup();
  render(<AgentTaskTable {...base} />);
  await user.click(
    screen.getByRole("button", { name: "Daily report", exact: true }),
  );
  expect(
    within(screen.getByRole("dialog", { name: "Daily report" })).getByText(
      "details",
    ),
  ).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.getAllByRole("row")).toHaveLength(3);
});

it("opens history and one-offs directly in their respective modal tabs", async () => {
  const user = userEvent.setup();
  render(<AgentTaskTable {...base} />);
  await user.click(
    screen.getAllByRole("button", { name: "History", exact: true })[0],
  );
  expect(
    within(screen.getByRole("dialog")).getByText("runs"),
  ).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Close" }));
  await user.click(
    screen.getByRole("button", { name: "One-off runs (2 active)" }),
  );
  expect(
    within(screen.getByRole("dialog", { name: "Weekly review" })).getByText(
      "one-offs",
    ),
  ).toBeInTheDocument();
});

it("keeps task actions scoped to their own row and prevents running paused or busy tasks", async () => {
  const user = userEvent.setup();
  render(<AgentTaskTable {...base} busyIds={new Set([alpha.id])} />);
  expect(
    screen.getByRole("button", { name: "Run Daily report now" }),
  ).toBeDisabled();
  expect(
    screen.getByRole("button", { name: "Run Weekly review now" }),
  ).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "Resume", exact: true }));
  expect(base.onToggle).toHaveBeenCalledWith(beta);
  await user.click(
    screen.getByRole("button", { name: "Delete Weekly review" }),
  );
  expect(base.onDelete).toHaveBeenCalledWith(beta);
  expect(base.onTrigger).not.toHaveBeenCalled();
});

it("opens newly created tasks and preserves the task thread link", () => {
  render(
    <AgentTaskTable
      {...base}
      defaultOpenTaskId={beta.id}
      tasks={[alpha, { ...beta, chat_conversation_id: "chat-example" }]}
    />,
  );
  expect(
    screen.getByRole("dialog", { name: "Weekly review" }),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("link", { name: "Open thread for Weekly review" }),
  ).toHaveAttribute("href", "/chat/chat-example");
});
