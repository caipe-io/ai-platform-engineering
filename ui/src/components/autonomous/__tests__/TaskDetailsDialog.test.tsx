/** @jest-environment jsdom */
import {
  act,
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
  trigger: {
    type: "cron",
    schedule: "0 9 * * *",
    timezone: "Europe/London",
    semantics: "unix",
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
  mockScheduleOneOff.mockResolvedValue({ one_off_run_id: "run-example" });
  mockRestoreVersion.mockResolvedValue({ task });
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
  expect(mockRunHistory).not.toHaveBeenCalled();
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
      request_id: expect.any(String),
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
  const promptRow = within(table)
    .getByRole("rowheader", { name: "prompt" })
    .closest("tr")!;
  expect(
    within(promptRow)
      .getAllByRole("cell")
      .map((cell) => cell.textContent),
  ).toEqual(["Earlier prompt", "Read status"]);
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
        error: "The upstream service was unavailable.",
        metadata: { source: "report" },
      },
    ],
  });
  render(<TaskDetailsDialog {...props} view="one-offs" />);
  expect(
    await screen.findByText("The upstream service was unavailable."),
  ).toBeInTheDocument();
  await user.click(screen.getByText("Run details", { exact: true }));
  expect(screen.getByText(/"source": "report"/)).toBeInTheDocument();
  expect(screen.getByText("Run ID: previous-run")).toBeInTheDocument();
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

it.each([false, true])(
  "ignores a superseded one-off response (error: %s)",
  async (lateError) => {
    const user = userEvent.setup();
    let finishInitial!: (value: { items: unknown[] }) => void;
    let rejectInitial!: (error: Error) => void;
    mockListDelayedRuns.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          finishInitial = resolve;
          rejectInitial = reject;
        }),
    );
    mockListDelayedRuns.mockResolvedValue({
      items: [
        {
          one_off_run_id: "new-run",
          status: "pending",
          run_at: "2026-12-10T10:00:00Z",
        },
      ],
    });
    render(<TaskDetailsDialog {...props} view="one-offs" />);
    fireEvent.change(screen.getByLabelText(/Run at/), {
      target: { value: "2026-12-10T10:00" },
    });
    await user.click(
      screen.getByRole("button", { name: "Schedule one-off run" }),
    );
    await screen.findByText("pending", { exact: true });
    await act(async () => {
      if (lateError) rejectInitial(new Error("Earlier request failed"));
      else finishInitial({ items: [] });
    });
    expect(
      screen.queryByText("Earlier request failed"),
    ).not.toBeInTheDocument();
    expect(screen.getByText("pending", { exact: true })).toBeInTheDocument();
  },
);

it("shows the existing webhook setup flow for a restored signing credential", async () => {
  const user = userEvent.setup();
  mockRestoreVersion.mockResolvedValue({
    task: {
      ...task,
      trigger: { type: "webhook", provider: "github", has_secret: true },
    },
    webhookSetupRequired: true,
    webhookSetupSecret: "generated-example-key",
  });
  render(<TaskDetailsDialog {...props} view="versions" />);
  await user.click(screen.getByRole("button", { name: "Restore version 1" }));
  expect(await screen.findByTestId("signing-secret-value")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Show signing secret" }));
  expect(screen.getByTestId("signing-secret-value")).toHaveTextContent(
    "generated-example-key",
  );
});

it("does not starve a slow one-off polling response", async () => {
  jest.useFakeTimers();
  try {
    const pending = {
      one_off_run_id: "slow-run",
      status: "pending",
      run_at: "2026-12-10T10:00:00Z",
    };
    let finish!: (value: { items: unknown[] }) => void;
    mockListDelayedRuns
      .mockResolvedValueOnce({ items: [pending] })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
    render(<TaskDetailsDialog {...props} view="one-offs" />);
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      jest.advanceTimersByTime(5000);
    });
    await act(async () => {
      jest.advanceTimersByTime(5000);
    });
    expect(mockListDelayedRuns).toHaveBeenCalledTimes(2);
    await act(async () => {
      finish({ items: [{ ...pending, status: "succeeded" }] });
    });
    expect(screen.getByText("succeeded", { exact: true })).toBeInTheDocument();
  } finally {
    jest.useRealTimers();
  }
});

it("reuses an idempotency key after an uncertain scheduling response", async () => {
  const user = userEvent.setup();
  mockScheduleOneOff.mockRejectedValueOnce(new Error("Request timed out"));
  render(<TaskDetailsDialog {...props} view="one-offs" />);
  fireEvent.change(screen.getByLabelText(/Run at/), {
    target: { value: "2026-12-10T10:00" },
  });
  await user.click(
    screen.getByRole("button", { name: "Schedule one-off run" }),
  );
  await screen.findByText("Request timed out");
  await user.click(
    screen.getByRole("button", { name: "Schedule one-off run" }),
  );
  await waitFor(() => expect(mockScheduleOneOff).toHaveBeenCalledTimes(2));
  expect(mockScheduleOneOff.mock.calls[0][1].request_id).toBe(
    mockScheduleOneOff.mock.calls[1][1].request_id,
  );
});

it("retries a failed first load without leaving the tab", async () => {
  const user = userEvent.setup();
  mockListDelayedRuns.mockRejectedValueOnce(new Error("Offline"));
  render(<TaskDetailsDialog {...props} view="one-offs" />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Offline");
  await user.click(
    screen.getByRole("button", { name: "Retry loading one-off runs" }),
  );
  expect(await screen.findByText("No one-off runs yet.")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("polls the current one-off list while a superseded request is still pending", async () => {
  jest.useFakeTimers();
  try {
    const pending = {
      one_off_run_id: "latest-run",
      status: "pending",
      run_at: "2026-12-10T10:00:00Z",
    };
    mockListDelayedRuns
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce({ items: [pending] })
      .mockResolvedValue({ items: [{ ...pending, status: "succeeded" }] });
    render(<TaskDetailsDialog {...props} view="one-offs" />);
    fireEvent.change(screen.getByLabelText(/Run at/), {
      target: { value: "2026-12-10T10:00" },
    });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Schedule one-off run" }),
      );
    });
    expect(screen.getByText("pending", { exact: true })).toBeInTheDocument();
    await act(async () => {
      jest.advanceTimersByTime(5000);
    });
    expect(screen.getByText("succeeded", { exact: true })).toBeInTheDocument();
    expect(mockListDelayedRuns).toHaveBeenCalledTimes(3);
  } finally {
    jest.useRealTimers();
  }
});

it("keeps an uncertain scheduling ID across modal dismissal and clears it after success", async () => {
  const user = userEvent.setup();
  const oneOffRequests = new Map<string, string>();
  mockScheduleOneOff.mockRejectedValueOnce(new Error("Response lost"));
  const { rerender } = render(
    <TaskDetailsDialog
      {...props}
      view="one-offs"
      oneOffRequests={oneOffRequests}
    />,
  );
  const submit = async () => {
    fireEvent.change(screen.getByLabelText(/Run at/), {
      target: { value: "2026-12-10T10:00" },
    });
    await user.click(
      screen.getByRole("button", { name: "Schedule one-off run" }),
    );
  };
  await submit();
  await screen.findByText("Response lost");
  rerender(
    <TaskDetailsDialog
      {...props}
      task={undefined}
      oneOffRequests={oneOffRequests}
    />,
  );
  rerender(
    <TaskDetailsDialog
      {...props}
      view="one-offs"
      oneOffRequests={oneOffRequests}
    />,
  );
  await submit();
  await waitFor(() => expect(oneOffRequests.size).toBe(0));
  await submit();
  await waitFor(() => expect(mockScheduleOneOff).toHaveBeenCalledTimes(3));
  const ids = mockScheduleOneOff.mock.calls.map((call) => call[1].request_id);
  expect(ids[1]).toBe(ids[0]);
  expect(ids[2]).not.toBe(ids[0]);
});

it("scopes uncertain scheduling IDs to the owner, task and payload", async () => {
  const user = userEvent.setup();
  const oneOffRequests = new Map<string, string>();
  mockScheduleOneOff.mockRejectedValue(new Error("Response lost"));
  const { rerender } = render(
    <TaskDetailsDialog
      {...props}
      view="one-offs"
      task={{ ...task, owner_id: "first@example.com" }}
      oneOffRequests={oneOffRequests}
    />,
  );
  const submit = async () => {
    fireEvent.change(screen.getByLabelText(/Run at/), {
      target: { value: "2026-12-10T10:00" },
    });
    await user.click(
      screen.getByRole("button", { name: "Schedule one-off run" }),
    );
    await screen.findByText("Response lost");
  };
  await submit();
  rerender(
    <TaskDetailsDialog
      {...props}
      view="one-offs"
      task={{ ...task, owner_id: "second@example.com" }}
      oneOffRequests={oneOffRequests}
    />,
  );
  await submit();
  rerender(
    <TaskDetailsDialog
      {...props}
      view="one-offs"
      task={{ ...task, id: "second-task", owner_id: "second@example.com" }}
      oneOffRequests={oneOffRequests}
    />,
  );
  await submit();
  fireEvent.change(screen.getByLabelText("Reason (optional)"), {
    target: { value: "Different request" },
  });
  await submit();
  expect(
    new Set(mockScheduleOneOff.mock.calls.map((call) => call[1].request_id))
      .size,
  ).toBe(4);
});

it("rejects a normalized local date instead of scheduling a different time", async () => {
  const user = userEvent.setup();
  render(<TaskDetailsDialog {...props} view="one-offs" />);
  fireEvent.change(screen.getByLabelText(/Run at/), {
    target: { value: "2027-03-28T01:30" },
  });
  const hour = Date.prototype.getHours;
  const shiftedHour = jest
    .spyOn(Date.prototype, "getHours")
    .mockImplementation(function (this: Date) {
      return (hour.call(this) + 1) % 24;
    });
  try {
    await user.click(
      screen.getByRole("button", { name: "Schedule one-off run" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This local time does not exist",
    );
    expect(mockScheduleOneOff).not.toHaveBeenCalled();
  } finally {
    shiftedHour.mockRestore();
  }
});

it.each([false, true])(
  "keeps restore mounted until the response is handled (setup: %s)",
  async (setup) => {
    const user = userEvent.setup();
    let finish!: (value: unknown) => void;
    mockRestoreVersion.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    render(<TaskDetailsDialog {...props} view="versions" />);
    await user.click(screen.getByRole("button", { name: "Restore version 1" }));
    await user.keyboard("{Escape}");
    expect(props.onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toHaveAttribute("aria-busy", "true");
    await act(async () => {
      finish(
        setup
          ? {
              task: {
                ...task,
                trigger: {
                  type: "webhook",
                  provider: "github",
                  has_secret: true,
                },
              },
              webhookSetupRequired: true,
              webhookSetupSecret: "one-time-example-secret",
            }
          : { task },
      );
    });
    if (setup) {
      expect(screen.getByTestId("signing-secret-value")).toBeInTheDocument();
      expect(screen.getByText(`/api/v1/hooks/${task.id}`)).toBeInTheDocument();
      expect(
        screen.getByText(/Use your webhook ingress host with this path/),
      ).toBeInTheDocument();
      expect(
        screen.queryByText(`http://localhost/api/v1/hooks/${task.id}`),
      ).not.toBeInTheDocument();
    }
    await user.keyboard("{Escape}");
    expect(props.onClose).toHaveBeenCalledTimes(1);
  },
);

it("does not clear a newer intent when an earlier duplicate POST finishes", async () => {
  const user = userEvent.setup();
  const oneOffRequests = new Map<string, string>();
  const finish: Array<(value: unknown) => void> = [];
  mockScheduleOneOff.mockImplementation(
    () => new Promise((resolve) => finish.push(resolve)),
  );
  const { rerender } = render(
    <TaskDetailsDialog
      {...props}
      view="one-offs"
      oneOffRequests={oneOffRequests}
    />,
  );
  const submit = async () => {
    fireEvent.change(screen.getByLabelText(/Run at/), {
      target: { value: "2026-12-10T10:00" },
    });
    await user.click(
      screen.getByRole("button", { name: "Schedule one-off run" }),
    );
  };
  const reopen = () => {
    rerender(
      <TaskDetailsDialog
        {...props}
        task={undefined}
        oneOffRequests={oneOffRequests}
      />,
    );
    rerender(
      <TaskDetailsDialog
        {...props}
        view="one-offs"
        oneOffRequests={oneOffRequests}
      />,
    );
  };
  await submit();
  reopen();
  await submit();
  expect(mockScheduleOneOff.mock.calls[0][1].request_id).toBe(
    mockScheduleOneOff.mock.calls[1][1].request_id,
  );
  await act(async () => {
    finish[0]({ one_off_run_id: "first-run" });
  });
  reopen();
  await submit();
  const newId = mockScheduleOneOff.mock.calls[2][1].request_id;
  expect(newId).not.toBe(mockScheduleOneOff.mock.calls[0][1].request_id);
  await act(async () => {
    finish[1]({ one_off_run_id: "first-run" });
  });
  expect([...oneOffRequests.values()]).toEqual([newId]);
  await act(async () => {
    finish[2]({ one_off_run_id: "second-run" });
  });
  expect(oneOffRequests.size).toBe(0);
});
