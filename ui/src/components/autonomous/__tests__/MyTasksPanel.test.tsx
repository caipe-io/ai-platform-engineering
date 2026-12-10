/**
 * @jest-environment jsdom
 */
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";

const mockListTasks = jest.fn();
const mockGetSettings = jest.fn();
const mockListLatestRuns = jest.fn();
const mockGetTask = jest.fn();
const mockUpdateTask = jest.fn();
const mockCreateTask = jest.fn();
const mockOneOffRequests = jest.fn();
jest.mock("@/components/autonomous/api", () => ({
  autonomousApi: {
    getSettings: (...a: unknown[]) => mockGetSettings(...a),
    listLatestRuns: (...a: unknown[]) => mockListLatestRuns(...a),
    listTasks: (...a: unknown[]) => mockListTasks(...a),
    createTask: (...a: unknown[]) => mockCreateTask(...a),
    updateTask: (...a: unknown[]) => mockUpdateTask(...a),
    deleteTask: jest.fn(),
    triggerTask: jest.fn(),
    getTask: (...a: unknown[]) => mockGetTask(...a),
  },
  AutonomousApiError: class extends Error {},
}));
jest.mock("@/components/autonomous/AgentTaskTable", () => ({
  AgentTaskTable: ({
    tasks,
    onToggleEnabled,
    onEdit,
    oneOffRequests,
  }: {
    tasks: Array<{ id: string }>;
    onToggleEnabled: (task: { id: string }) => void;
    onEdit: (task: { id: string }) => void;
    oneOffRequests: Map<string, string>;
  }) => {
    mockOneOffRequests(oneOffRequests);
    return (
      <div data-testid="task-table">
        {tasks.map((t) => t.id).join(",")}
        {tasks.map((t) => (
          <button key={t.id} onClick={() => onToggleEnabled(t)}>
            Toggle {t.id}
          </button>
        ))}
        {tasks.map((t) => (
          <button key={t.id} onClick={() => onEdit(t)}>
            Edit {t.id}
          </button>
        ))}
      </div>
    );
  },
}));
jest.mock("@/components/autonomous/TaskFormDialog", () => ({
  TaskFormDialog: ({ onSubmit }: { onSubmit: (task: unknown) => void }) => (
    <button onClick={() => onSubmit({ name: "Renamed" })}>Save edit</button>
  ),
}));
jest.mock("@/components/ui/toast", () => ({
  useToast: () => ({ toast: jest.fn() }),
}));

import { MyTasksPanel } from "@/components/autonomous/MyTasksPanel";

const agents = [
  { id: "deploy-agent", name: "Deploy Agent", owner_team_slug: "primary" },
  {
    id: "incident-agent",
    name: "Incident Agent",
    owner_team_slug: "secondary",
  },
];

function task(id: string, agentId: string, owner: string) {
  return {
    id,
    name: id,
    enabled: true,
    owner_id: owner,
    dynamic_agent_id: agentId,
    trigger: { type: "cron", cron: "0 2 * * *" },
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockListTasks.mockResolvedValue([]);
  mockListLatestRuns.mockResolvedValue([]);
  mockGetSettings.mockResolvedValue({
    minimum_schedule_interval_seconds: 1800,
    enabled_webhook_providers: ["github", "jira", "slack", "pagerduty"],
  });
});

it("renders a section for every schedulable agent, including empty ones", async () => {
  render(
    <MyTasksPanel agents={agents} currentUserEmail="test-user@example.com" />,
  );
  await waitFor(() => expect(mockListTasks).toHaveBeenCalled());
  expect(await screen.findByText("Deploy Agent")).toBeInTheDocument();
  expect(screen.getByText("Incident Agent")).toBeInTheDocument();
  expect(screen.getAllByText("No tasks")).toHaveLength(agents.length);
});

it("keeps owned history visible when its execution agent is unavailable", async () => {
  mockListTasks.mockResolvedValue([
    task("imported", "removed-agent", "test-user@example.com"),
  ]);
  render(<MyTasksPanel agents={[]} currentUserEmail="test-user@example.com" />);
  fireEvent.click(await screen.findByRole("button", { name: /removed-agent/ }));
  expect(
    await screen.findByRole("button", { name: "Edit imported" }),
  ).toBeEnabled();
  expect(screen.getByText("Unavailable")).toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: /New task/ }),
  ).not.toBeInTheDocument();
});

it("starts every agent section collapsed", async () => {
  mockListTasks.mockResolvedValue([
    task("mine", "deploy-agent", "test-user@example.com"),
  ]);
  render(
    <MyTasksPanel agents={agents} currentUserEmail="test-user@example.com" />,
  );
  await waitFor(() => expect(mockListTasks).toHaveBeenCalled());
  await screen.findByText("Deploy Agent");
  // No task list is rendered until a section is opened.
  expect(screen.queryByTestId("task-table")).not.toBeInTheDocument();
  screen.getAllByRole("button", { expanded: false });
});

it("reveals the task list once a section is expanded", async () => {
  mockListTasks.mockResolvedValue([
    task("mine", "deploy-agent", "test-user@example.com"),
  ]);
  render(
    <MyTasksPanel agents={agents} currentUserEmail="test-user@example.com" />,
  );
  const header = await screen.findByText("Deploy Agent");
  fireEvent.click(header);
  expect(await screen.findByTestId("task-table")).toHaveTextContent("mine");
});

it("filters out tasks owned by other users", async () => {
  mockListTasks.mockResolvedValue([
    task("mine", "deploy-agent", "test-user@example.com"),
    task("theirs", "deploy-agent", "other-user@example.com"),
  ]);

  render(
    <MyTasksPanel agents={agents} currentUserEmail="test-user@example.com" />,
  );
  fireEvent.click(await screen.findByText("Deploy Agent"));
  const table = await screen.findByTestId("task-table");
  expect(table).toHaveTextContent("mine");
  expect(table).not.toHaveTextContent("theirs");
});

it("orders agents with tasks before empty agents", async () => {
  mockListTasks.mockResolvedValue([
    task("t1", "incident-agent", "test-user@example.com"),
  ]);

  render(
    <MyTasksPanel agents={agents} currentUserEmail="test-user@example.com" />,
  );
  // Sort order only settles once tasks land, so wait on the ordering itself
  // rather than on a heading that renders before the fetch resolves.
  await waitFor(() =>
    expect(
      screen.getAllByTestId("agent-section-name").map((n) => n.textContent),
    ).toEqual(["Incident Agent", "Deploy Agent"]),
  );
});

it("tells a member with no enabled agents to ask their team admin", async () => {
  render(<MyTasksPanel agents={[]} currentUserEmail="test-user@example.com" />);
  expect(
    await screen.findByText(/ask your team admin to turn on autonomous/i),
  ).toBeInTheDocument();
});

it("shows a retry affordance when the task fetch fails", async () => {
  mockListTasks.mockRejectedValue(new Error("boom"));
  render(
    <MyTasksPanel agents={agents} currentUserEmail="test-user@example.com" />,
  );
  expect(
    await screen.findByRole("button", { name: /retry/i }),
  ).toBeInTheDocument();
});

it("finishes loading without discarding a task created before the initial list returns", async () => {
  let finishInitial!: (tasks: unknown[]) => void;
  mockListTasks.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishInitial = resolve;
      }),
  );
  const created = task("created", "deploy-agent", "test-user@example.com");
  mockCreateTask.mockResolvedValue({ task: created });
  render(
    <MyTasksPanel agents={agents} currentUserEmail="test-user@example.com" />,
  );
  expect(screen.getByRole("button", { name: "Refresh" })).toBeDisabled();
  const section = screen.getByText("Deploy Agent").closest("section")!;
  fireEvent.click(within(section).getByRole("button", { name: /New task/ }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save edit" }));
  });
  expect(mockCreateTask).toHaveBeenCalledTimes(1);
  await act(async () => {
    finishInitial([]);
  });
  expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
  expect(
    screen.getByText("Active", { selector: "dt" }).parentElement,
  ).toHaveTextContent("1");
  expect(screen.getByTestId("task-table")).toHaveTextContent("created");
});

describe("pending-ack polling", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  function pendingTask() {
    return {
      ...task("t1", "deploy-agent", "test-user@example.com"),
      last_ack: { ack_status: "pending" },
    };
  }

  it("re-fetches while an ack is in flight so the spinner resolves itself", async () => {
    mockListTasks.mockResolvedValue([pendingTask()]);
    render(
      <MyTasksPanel agents={agents} currentUserEmail="test-user@example.com" />,
    );
    // Flush the initial fetch so `tasks` (and therefore the pending-ack
    // effect) has actually settled before the clock moves.
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockListTasks).toHaveBeenCalledTimes(1);

    await act(async () => {
      jest.advanceTimersByTime(5000);
    });
    expect(mockListTasks.mock.calls.length).toBeGreaterThan(1);
  });

  it("clears the active one-off counter after completion while the dialog is closed", async () => {
    const pending = {
      ...task("t1", "deploy-agent", "test-user@example.com"),
      active_one_off_count: 1,
    };
    mockListTasks
      .mockResolvedValueOnce([pending])
      .mockResolvedValue([{ ...pending, active_one_off_count: 0 }]);
    render(
      <MyTasksPanel agents={agents} currentUserEmail="test-user@example.com" />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    const summary = screen.getByText("Active one-offs").parentElement!;
    expect(within(summary).getByRole("definition")).toHaveTextContent(/^1$/);
    await act(async () => {
      jest.advanceTimersByTime(10000);
    });
    expect(within(summary).getByRole("definition")).toHaveTextContent(/^0$/);
  });

  it("keeps refreshing task counts after every ack has settled", async () => {
    mockListTasks.mockResolvedValue([
      {
        ...task("t1", "deploy-agent", "test-user@example.com"),
        last_ack: { ack_status: "ok" },
      },
    ]);
    render(
      <MyTasksPanel agents={agents} currentUserEmail="test-user@example.com" />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockListTasks).toHaveBeenCalledTimes(1);

    for (let tick = 0; tick < 2; tick += 1) {
      await act(async () => {
        jest.advanceTimersByTime(10000);
      });
    }
    expect(mockListTasks).toHaveBeenCalledTimes(3);
  });
});

it("pauses using the latest task configuration and preserves its prompt", async () => {
  const original = task("mine", "deploy-agent", "test-user@example.com");
  const latest = {
    ...original,
    revision: 4,
    prompt: "Updated in another session",
  };
  mockListTasks.mockResolvedValue([original]);
  mockGetTask.mockResolvedValue(latest);
  mockUpdateTask.mockResolvedValue({ task: { ...latest, enabled: false } });
  render(
    <MyTasksPanel agents={agents} currentUserEmail="test-user@example.com" />,
  );
  fireEvent.click(await screen.findByText("Deploy Agent"));
  fireEvent.click(await screen.findByRole("button", { name: "Toggle mine" }));
  await waitFor(() =>
    expect(mockUpdateTask).toHaveBeenCalledWith("mine", {
      ...latest,
      enabled: false,
    }),
  );
});

it("submits the revision displayed when editing instead of replacing a newer task", async () => {
  const original = {
    ...task("mine", "deploy-agent", "test-user@example.com"),
    revision: 4,
  };
  mockListTasks.mockResolvedValue([original]);
  mockUpdateTask.mockResolvedValue({
    task: { ...original, name: "Renamed", revision: 5 },
  });
  render(
    <MyTasksPanel agents={agents} currentUserEmail="test-user@example.com" />,
  );
  fireEvent.click(await screen.findByText("Deploy Agent"));
  fireEvent.click(await screen.findByRole("button", { name: "Edit mine" }));
  fireEvent.click(screen.getByRole("button", { name: "Save edit" }));
  await waitFor(() =>
    expect(mockUpdateTask).toHaveBeenCalledWith(
      "mine",
      expect.objectContaining({ name: "Renamed", revision: 4 }),
    ),
  );
});

it("keeps task controls available when latest-run summaries fail", async () => {
  mockListTasks.mockResolvedValue([
    task("mine", "deploy-agent", "test-user@example.com"),
  ]);
  mockListLatestRuns.mockRejectedValue(new Error("unavailable"));
  render(
    <MyTasksPanel agents={agents} currentUserEmail="test-user@example.com" />,
  );
  expect(await screen.findByRole("status")).toHaveTextContent(
    "Run status could not be loaded",
  );
  const header = screen.getByRole("button", { name: /Deploy Agent/ });
  expect(
    within(header).queryByTitle("Tasks whose latest run is running"),
  ).not.toBeInTheDocument();
  expect(
    within(header).queryByTitle("Tasks whose latest run failed"),
  ).not.toBeInTheDocument();
  fireEvent.click(screen.getByText("Deploy Agent"));
  expect(
    await screen.findByRole("button", { name: "Edit mine" }),
  ).toBeEnabled();
});

it("shows owned task and latest-run counts in collapsed agent headers", async () => {
  mockListTasks.mockResolvedValue([
    task("running", "deploy-agent", "test-user@example.com"),
    {
      ...task("imported", "deploy-agent", "test-user@example.com"),
      enabled: false,
      last_run: { status: "failed" },
    },
    {
      ...task("recovered", "deploy-agent", "test-user@example.com"),
      last_run: { status: "failed" },
    },
    task("foreign", "deploy-agent", "other-user@example.com"),
    task("other-agent", "incident-agent", "test-user@example.com"),
  ]);
  mockListLatestRuns.mockResolvedValue([
    { task_id: "running", status: "running" },
    { task_id: "recovered", status: "success" },
    { task_id: "foreign", status: "failed" },
    { task_id: "other-agent", status: "failed" },
  ]);
  render(
    <MyTasksPanel agents={agents} currentUserEmail="test-user@example.com" />,
  );
  const deploy = await screen.findByRole("button", {
    name: /Deploy Agent.*Failed 1/,
  });
  expect(within(deploy).queryByText(/\d+ tasks?/)).not.toBeInTheDocument();
  for (const [title, text] of [
    ["Enabled tasks", "Active 2"],
    ["Paused tasks", "Paused 1"],
    ["Tasks whose latest run is running", "Running 1"],
    ["Tasks whose latest run failed", "Failed 1"],
  ])
    expect(within(deploy).getByTitle(title)).toHaveTextContent(text);
  const incident = screen.getByRole("button", { name: /Incident Agent/ });
  expect(
    within(incident).getByTitle("Tasks whose latest run failed"),
  ).toHaveTextContent("Failed 1");
  expect(
    within(incident).queryByTitle("Tasks whose latest run is running"),
  ).not.toBeInTheDocument();
  expect(within(incident).queryByTitle("Paused tasks")).not.toBeInTheDocument();
  expect(deploy).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByTestId("task-table")).not.toBeInTheDocument();
});

it("updates the per-agent failure count when its latest run recovers", async () => {
  mockListTasks.mockResolvedValue([
    task("mine", "deploy-agent", "test-user@example.com"),
  ]);
  mockListLatestRuns
    .mockResolvedValueOnce([{ task_id: "mine", status: "failed" }])
    .mockResolvedValue([{ task_id: "mine", status: "success" }]);
  render(
    <MyTasksPanel agents={agents} currentUserEmail="test-user@example.com" />,
  );
  await screen.findByRole("button", { name: /Deploy Agent.*Failed 1/ });
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  const header = screen.getByRole("button", { name: /Deploy Agent/ });
  await waitFor(() =>
    expect(
      within(header).queryByTitle("Tasks whose latest run failed"),
    ).not.toBeInTheDocument(),
  );
  expect(within(header).getByTitle("Enabled tasks")).toHaveTextContent(
    "Active 1",
  );
  expect(header).toHaveAttribute("aria-expanded", "false");
});

it("ignores an older run-summary response after refreshing", async () => {
  let finishOld!: (runs: unknown[]) => void;
  let finishNew!: (runs: unknown[]) => void;
  mockListTasks.mockResolvedValue([
    task("mine", "deploy-agent", "test-user@example.com"),
  ]);
  mockListLatestRuns
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOld = resolve;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishNew = resolve;
        }),
    );
  render(
    <MyTasksPanel agents={agents} currentUserEmail="test-user@example.com" />,
  );
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled(),
  );
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await act(async () => {
    finishNew([]);
  });
  await act(async () => {
    finishOld([{ task_id: "mine", status: "failed" }]);
  });
  expect(screen.getByText("Failed last run").parentElement).toHaveTextContent(
    "Failed last run0",
  );
});

it("preserves mounted task controls when a background refresh fails", async () => {
  jest.useFakeTimers();
  try {
    const mine = task("mine", "deploy-agent", "test-user@example.com");
    mockListTasks
      .mockResolvedValueOnce([mine])
      .mockRejectedValue(new Error("offline"));
    render(
      <MyTasksPanel agents={agents} currentUserEmail="test-user@example.com" />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(screen.getByRole("button", { name: /^Deploy Agent/ }));
    const table = screen.getByTestId("task-table");
    await act(async () => {
      jest.advanceTimersByTime(10000);
    });
    expect(screen.getByTestId("task-table")).toBe(table);
    expect(
      screen.getByRole("button", { name: "Toggle mine" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "current view is preserved",
    );
  } finally {
    jest.useRealTimers();
  }
});

it("does not let an earlier background list undo a successful pause", async () => {
  jest.useFakeTimers();
  try {
    const mine = task("mine", "deploy-agent", "test-user@example.com");
    let finish!: (value: unknown[]) => void;
    mockListTasks.mockResolvedValueOnce([mine]).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    mockGetTask.mockResolvedValue(mine);
    mockUpdateTask.mockResolvedValue({ task: { ...mine, enabled: false } });
    render(
      <MyTasksPanel agents={agents} currentUserEmail="test-user@example.com" />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(screen.getByRole("button", { name: /^Deploy Agent/ }));
    await act(async () => {
      jest.advanceTimersByTime(10000);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Toggle mine" }));
    });
    await act(async () => {
      finish([mine]);
    });
    expect(
      screen.getByText("Paused", { selector: "dt" }).parentElement,
    ).toHaveTextContent("1");
  } finally {
    jest.useRealTimers();
  }
});

it("does not duplicate a created task returned by a poll before the create response", async () => {
  jest.useFakeTimers();
  try {
    const created = task("created", "deploy-agent", "test-user@example.com");
    let finishCreate!: (value: unknown) => void;
    mockCreateTask.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishCreate = resolve;
        }),
    );
    mockListTasks.mockResolvedValueOnce([]).mockResolvedValue([created]);
    render(
      <MyTasksPanel agents={agents} currentUserEmail="test-user@example.com" />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(screen.getByRole("button", { name: "Save edit" }));
    await act(async () => {
      jest.advanceTimersByTime(10000);
    });
    await act(async () => {
      finishCreate({ task: created });
    });
    expect(
      screen.getAllByRole("button", { name: "Toggle created" }),
    ).toHaveLength(1);
    const summary = screen.getByText("Active", {
      selector: "dt",
    }).parentElement!;
    expect(within(summary).getByRole("definition")).toHaveTextContent(/^1$/);
  } finally {
    jest.useRealTimers();
  }
});

it("keeps polling after a successful mutation supersedes an unfinished list", async () => {
  jest.useFakeTimers();
  try {
    const mine = task("mine", "deploy-agent", "test-user@example.com");
    mockListTasks
      .mockResolvedValueOnce([mine])
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValue([{ ...mine, enabled: false }]);
    mockGetTask.mockResolvedValue(mine);
    mockUpdateTask.mockResolvedValue({ task: { ...mine, enabled: false } });
    render(
      <MyTasksPanel agents={agents} currentUserEmail="test-user@example.com" />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(screen.getByRole("button", { name: /^Deploy Agent/ }));
    await act(async () => {
      jest.advanceTimersByTime(10000);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Toggle mine" }));
    });
    await act(async () => {
      jest.advanceTimersByTime(10000);
    });
    expect(mockListTasks).toHaveBeenCalledTimes(3);
  } finally {
    jest.useRealTimers();
  }
});

it("retains pending request IDs across section dismissal and clears them for another user", async () => {
  mockListTasks.mockResolvedValue([
    task("mine", "deploy-agent", "first@example.com"),
  ]);
  const { rerender } = render(
    <MyTasksPanel agents={agents} currentUserEmail="first@example.com" />,
  );
  fireEvent.click(await screen.findByRole("button", { name: /^Deploy Agent/ }));
  const requests = mockOneOffRequests.mock.calls.at(-1)[0] as Map<
    string,
    string
  >;
  requests.set("uncertain", "request-id");
  fireEvent.click(screen.getByRole("button", { name: /^Deploy Agent/ }));
  fireEvent.click(screen.getByRole("button", { name: /^Deploy Agent/ }));
  expect(mockOneOffRequests.mock.calls.at(-1)[0]).toBe(requests);
  expect(requests.get("uncertain")).toBe("request-id");
  rerender(
    <MyTasksPanel agents={agents} currentUserEmail="second@example.com" />,
  );
  await waitFor(() => expect(requests.size).toBe(0));
});

it("shows migration information only for the current owner's imported tasks", async () => {
  mockListTasks.mockResolvedValue([
    {
      ...task("imported", "deploy-agent", "first@example.com"),
      migration: {
        source: "scheduler",
        schedule_id: "imported",
        migrated_at: "2026-12-01T00:00:00Z",
      },
    },
  ]);
  const { rerender } = render(
    <MyTasksPanel agents={agents} currentUserEmail="first@example.com" />,
  );
  expect(
    await screen.findByText(/Your scheduled jobs have moved to Autonomous/),
  ).toHaveTextContent(
    "paused states, one-off runs and history have been preserved",
  );
  rerender(
    <MyTasksPanel agents={agents} currentUserEmail="second@example.com" />,
  );
  expect(
    screen.queryByText(/Your scheduled jobs have moved to Autonomous/),
  ).not.toBeInTheDocument();
  await waitFor(() => expect(mockListTasks).toHaveBeenCalledTimes(2));
  expect(
    screen.queryByText(/Your scheduled jobs have moved to Autonomous/),
  ).not.toBeInTheDocument();
});

it("hides migration information after all owned imported tasks have been deleted", async () => {
  mockListTasks
    .mockResolvedValueOnce([
      {
        ...task("imported", "deploy-agent", "test-user@example.com"),
        migration: {
          source: "scheduler",
          schedule_id: "imported",
          migrated_at: "2026-12-01T00:00:00Z",
        },
      },
    ])
    .mockResolvedValue([
      task("native", "deploy-agent", "test-user@example.com"),
    ]);
  render(
    <MyTasksPanel agents={agents} currentUserEmail="test-user@example.com" />,
  );
  expect(
    await screen.findByText(/Your scheduled jobs have moved to Autonomous/),
  ).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() =>
    expect(
      screen.queryByText(/Your scheduled jobs have moved to Autonomous/),
    ).not.toBeInTheDocument(),
  );
});

it("ignores a former user's imported tasks when their request finishes after an identity change", async () => {
  let finishOld!: (value: unknown[]) => void;
  mockListTasks
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOld = resolve;
        }),
    )
    .mockResolvedValue([]);
  const { rerender } = render(
    <MyTasksPanel agents={agents} currentUserEmail="first@example.com" />,
  );
  rerender(
    <MyTasksPanel agents={agents} currentUserEmail="second@example.com" />,
  );
  await act(async () => {
    finishOld([
      {
        ...task("imported", "deploy-agent", "first@example.com"),
        migration: {
          source: "scheduler",
          schedule_id: "imported",
          migrated_at: "2026-12-01T00:00:00Z",
        },
      },
    ]);
  });
  expect(
    screen.queryByText(/Your scheduled jobs have moved to Autonomous/),
  ).not.toBeInTheDocument();
});

it("shows the notice from an owned imported task when settings cannot be read", async () => {
  mockGetSettings.mockRejectedValue(new Error("Settings unavailable"));
  mockListTasks.mockResolvedValue([
    {
      ...task("imported", "deploy-agent", "test-user@example.com"),
      migration: {
        source: "scheduler",
        schedule_id: "imported",
        migrated_at: "2026-12-01T00:00:00Z",
      },
    },
  ]);
  render(
    <MyTasksPanel agents={agents} currentUserEmail="test-user@example.com" />,
  );
  expect(
    await screen.findByText(/Your scheduled jobs have moved to Autonomous/),
  ).toBeInTheDocument();
});

it("shows the migration notice for owned imported history without an available agent", async () => {
  mockListTasks.mockResolvedValue([
    {
      ...task("imported", "removed-agent", "test-user@example.com"),
      migration: {
        source: "scheduler",
        schedule_id: "imported",
        migrated_at: "2026-12-01T00:00:00Z",
      },
    },
  ]);
  render(<MyTasksPanel agents={[]} currentUserEmail="test-user@example.com" />);
  expect(
    await screen.findByText(/Your scheduled jobs have moved to Autonomous/),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: /removed-agent/ }),
  ).toBeInTheDocument();
  expect(screen.getByText("Unavailable")).toBeInTheDocument();
});

it("hides the migration notice when there are no remaining tasks or available agents", async () => {
  render(<MyTasksPanel agents={[]} currentUserEmail="test-user@example.com" />);
  expect(
    await screen.findByText(/No agents have autonomous turned on yet/),
  ).toBeInTheDocument();
  await waitFor(() => expect(mockListTasks).toHaveBeenCalled());
  expect(
    screen.queryByText(/Your scheduled jobs have moved to Autonomous/),
  ).not.toBeInTheDocument();
});
