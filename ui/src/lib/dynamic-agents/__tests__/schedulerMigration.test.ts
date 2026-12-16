import {
  migrateSchedulerAgentTools,
  migrateSchedulerInterrupts,
  migrateSchedulerToolSelection,
} from "../schedulerMigration";
import { getCollection } from "@/lib/mongodb";
import { reconcileAgentRelationships } from "@/lib/rbac/openfga-agent-tools";
import { prepareAgentExecution } from "@/lib/harness-agent-publication";
import type {
  DynamicAgentConfig,
  MCPServerConfig,
} from "@/types/dynamic-agent";

jest.mock("@/lib/mongodb", () => ({ getCollection: jest.fn() }));
jest.mock("@/lib/rbac/openfga-agent-tools", () => ({
  reconcileAgentRelationships: jest.fn(),
}));
jest.mock("@/lib/harness-agent-publication", () => ({
  prepareAgentExecution: jest.fn(),
}));
jest.mock("@/lib/agent-mutation-lock", () => ({
  withAgentMutationLock: jest.fn(async (_id, operation) => operation()),
}));
const originalMigrationFlag = process.env.SCHEDULER_MIGRATION_ENABLED;
const originalHarnessFlag = process.env.HARNESS_ENGINE_DEEP_AGENTS_ENABLED;
afterEach(() => {
  for (const [name, value] of [
    ["SCHEDULER_MIGRATION_ENABLED", originalMigrationFlag],
    ["HARNESS_ENGINE_DEEP_AGENTS_ENABLED", originalHarnessFlag],
  ]) {
    if (value === undefined) delete process.env[name!];
    else process.env[name!] = value;
  }
});
const legacy = new Set(["scheduler"]);
const source = (
  id: string,
  tools: DynamicAgentConfig["allowed_tools"],
): DynamicAgentConfig => ({
  _id: id,
  name: id,
  allowed_tools: tools,
  owner_id: "owner@example.com",
  owner_team_slug: "example-team",
  owner_subject: "owner-subject",
  visibility: "team",
  system_prompt: "Work with the user's providers.",
  subagents: [],
  skills: [],
  enabled: true,
  is_system: false,
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
});
const native: MCPServerConfig = {
  _id: "autonomous",
  name: "Autonomous",
  enabled: true,
  transport: "http",
  endpoint: "https://gateway.example.test/mcp/autonomous",
  credential_sources: [
    { kind: "caller_token", target: "header", name: "X-CAIPE-Provider-Token" },
  ],
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
};
let documents: DynamicAgentConfig[];
let catalog: MCPServerConfig[];
const findOne = jest.fn();
const updateOne = jest.fn();
const updateCatalog = jest.fn();
beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.HARNESS_ENGINE_DEEP_AGENTS_ENABLED;
  process.env.SCHEDULER_MIGRATION_ENABLED = "true";
  documents = [];
  catalog = [native];
  updateCatalog.mockImplementation(async (filter, update) => {
    const index = catalog.findIndex(
      (server) =>
        server._id === filter._id && server.updated_at === filter.updated_at,
    );
    if (index < 0) return { matchedCount: 0 };
    catalog[index] = { ...catalog[index], ...update.$set };
    return { matchedCount: 1 };
  });
  findOne.mockImplementation(
    async ({ _id }) => documents.find((doc) => doc._id === _id) ?? null,
  );
  updateOne.mockImplementation(async (filter, update) => {
    const index = documents.findIndex(
      (doc) => doc._id === filter._id && doc.updated_at === filter.updated_at,
    );
    if (index < 0) return { matchedCount: 0 };
    documents[index] = { ...documents[index], ...update.$set };
    return { matchedCount: 1 };
  });
  jest.mocked(getCollection).mockImplementation(
    async (name) =>
      (name === "dynamic_agents"
        ? {
            find: () => ({ toArray: async () => documents }),
            findOne,
            updateOne,
          }
        : {
            find: () => ({ toArray: async () => catalog }),
            updateOne: updateCatalog,
          }) as never,
  );
  jest
    .mocked(reconcileAgentRelationships)
    .mockResolvedValue({ enabled: true, writes: 1, deletes: 1 });
  jest.mocked(prepareAgentExecution).mockResolvedValue(null);
});

it("maps selected legacy tools and preserves other providers and native selections", () => {
  const allowed = {
    scheduler: [
      "create_schedule",
      "list_schedules",
      "update_schedule",
      "pause_schedule",
    ],
    autonomous: ["list_agents"],
    github: true,
  };
  expect(migrateSchedulerToolSelection(allowed, legacy, "autonomous")).toEqual({
    autonomous: ["list_agents", "create_task", "list_tasks", "update_task"],
    github: true,
  });
  expect(allowed.scheduler).toContain("pause_schedule");
});
it.each([true, []])(
  "maps legacy all-tools selection without granting new Autonomous capabilities (%p)",
  (selection) => {
    const next = migrateSchedulerToolSelection(
      { scheduler: selection as true | string[] },
      legacy,
      "autonomous",
    );
    expect(new Set(next?.autonomous as string[])).toEqual(
      new Set([
        "create_task",
        "list_tasks",
        "get_task",
        "update_task",
        "schedule_one_off",
        "list_one_off_runs",
        "delete_task",
      ]),
    );
  },
);
it("preserves already-native tool names saved under the old server", () => {
  expect(
    migrateSchedulerToolSelection(
      {
        scheduler: [
          "create_schedule",
          "create_task",
          "list_agents",
          "restore_task_version",
        ],
      },
      legacy,
      "autonomous",
    ),
  ).toEqual({
    autonomous: ["create_task", "list_agents", "restore_task_version"],
  });
});
it.each([true, []])(
  "preserves an existing native all-tools selection (%p)",
  (selection) => {
    expect(
      migrateSchedulerToolSelection(
        {
          scheduler: ["get_schedule"],
          autonomous: selection as true | string[],
        },
        legacy,
        "autonomous",
      )?.autonomous,
    ).toEqual(selection);
  },
);
it.each(["pause_schedule", "resume_schedule", "restart_schedule"])(
  "rejects a narrower %s grant before widening it",
  (tool) => {
    expect(() =>
      migrateSchedulerToolSelection(
        { scheduler: [tool] },
        legacy,
        "autonomous",
      ),
    ).toThrow("without widening access");
  },
);
it("does not add access when the native update tool was already selected", () => {
  expect(
    migrateSchedulerToolSelection(
      { scheduler: ["pause_schedule"], autonomous: ["update_task"] },
      legacy,
      "autonomous",
    ),
  ).toEqual({ autonomous: ["update_task"] });
});
it("preserves unrelated approval policies and renames equivalent tool policies", () => {
  const policy = {
    allowed_decisions: ["approve", "reject"] as ("approve" | "reject")[],
  };
  expect(
    migrateSchedulerInterrupts(
      { scheduler: { create_schedule: policy }, github: { "*": true } },
      { scheduler: ["create_schedule"] },
      legacy,
      "autonomous",
    ),
  ).toEqual({ autonomous: { create_task: policy }, github: { "*": true } });
});
it("rejects conflicting approval policies for consolidated tools", () => {
  expect(() =>
    migrateSchedulerInterrupts(
      { scheduler: { pause_schedule: true } },
      { scheduler: ["pause_schedule", "update_schedule"] },
      legacy,
      "autonomous",
    ),
  ).toThrow("conflict after consolidation");
});
it("ignores policies for tools outside the selected legacy capabilities", () => {
  expect(migrateSchedulerInterrupts(
    { scheduler: { update_schedule: true, pause_schedule: false, removed_tool: true } },
    { scheduler: ["update_schedule"] }, legacy, "autonomous",
  )).toEqual({ autonomous: { update_task: true } });
});
it("drops approval rules for a disabled legacy binding", () => {
  expect(migrateSchedulerInterrupts(
    { scheduler: { "*": { allowed_decisions: ["reject"] } }, autonomous: { update_task: true } },
    { scheduler: false }, legacy, "autonomous",
  )).toEqual({ autonomous: { update_task: true } });
});
it("still rejects conflicting active policies for an all-tools binding", () => {
  expect(() => migrateSchedulerInterrupts(
    { scheduler: { update_schedule: true, pause_schedule: false } },
    { scheduler: true }, legacy, "autonomous",
  )).toThrow("conflict after consolidation");
});
it("retains an existing stricter native approval wildcard", () => {
  expect(
    migrateSchedulerInterrupts(
      { autonomous: { "*": true } },
      { scheduler: ["get_schedule"] },
      legacy,
      "autonomous",
    ),
  ).toEqual({ autonomous: { "*": true } });
});
it("rejects a later native wildcard that overrides the matching reject-only entry", () => {
  const reject = { allowed_decisions: ["reject"] as "reject"[] };
  expect(() => migrateSchedulerInterrupts(
    { scheduler: { get_schedule: reject }, autonomous: { get_task: reject, "*": true } },
    { scheduler: ["get_schedule"] }, legacy, "autonomous",
  )).toThrow("Scheduler and Autonomous approval policies conflict");
});
it("accepts the effective explicit policy after an earlier native wildcard", () => {
  const reject = { allowed_decisions: ["reject"] as "reject"[] };
  const policies = { scheduler: { get_schedule: reject }, autonomous: { "*": true, get_task: reject } };
  expect(migrateSchedulerInterrupts(policies, { scheduler: ["get_schedule"] }, legacy, "autonomous"))
    .toEqual({ autonomous: policies.autonomous });
});
it("compares the effective legacy wildcard restriction rather than an overridden entry", () => {
  const reject = { allowed_decisions: ["reject"] as "reject"[] };
  expect(() => migrateSchedulerInterrupts(
    { scheduler: { get_schedule: true, "*": reject }, autonomous: { get_task: true } },
    { scheduler: ["get_schedule"] }, legacy, "autonomous",
  )).toThrow("Scheduler and Autonomous approval policies conflict");
});
it("places a required policy after a later disabled wildcard", () => {
  const reject = { allowed_decisions: ["reject"] as "reject"[] };
  const result = migrateSchedulerInterrupts(
    { scheduler: { get_schedule: reject }, autonomous: { get_task: false, "*": false } },
    { scheduler: ["get_schedule"] }, legacy, "autonomous",
  );
  expect(Object.keys(result!.autonomous)).toEqual(["*", "get_task"]);
  expect(result!.autonomous.get_task).toEqual(reject);
});
it("does not require Autonomous MCP when no legacy clients exist", async () => {
  catalog = [];
  documents = [
    source("native-client", { autonomous: ["list_tasks"], github: true }),
  ];
  expect(await migrateSchedulerAgentTools()).toBe(0);
  expect(updateOne).not.toHaveBeenCalled();
});
it("removes a disabled legacy binding without enabling optional MCP", async () => {
  catalog = [];
  documents = [source("disabled-client", { scheduler: false, github: true })];
  expect(await migrateSchedulerAgentTools()).toBe(1);
  expect(documents[0].allowed_tools).toEqual({ github: true });
});
it.each(["missing", "disabled", "empty-credentials"])(
  "preflights all clients before writes when target is %s",
  async (condition) => {
    catalog =
      condition === "missing"
        ? []
        : [
            {
              ...native,
              ...(condition === "disabled"
                ? { enabled: false }
                : { credential_sources: [] }),
            },
          ];
    documents = [
      source("first", { scheduler: ["get_schedule"] }),
      source("second", { scheduler: [] }),
    ];
    await expect(migrateSchedulerAgentTools()).rejects.toThrow(
      "requires an enabled Autonomous MCP",
    );
    expect(reconcileAgentRelationships).not.toHaveBeenCalled();
    expect(updateOne).not.toHaveBeenCalled();
  },
);
it("preflights every selection before converting any agent", async () => {
  documents = [
    source("first", { scheduler: ["get_schedule"] }),
    source("second", { scheduler: ["unsupported_tool"] }),
  ];
  await expect(migrateSchedulerAgentTools()).rejects.toThrow(
    "no Autonomous equivalent",
  );
  expect(updateOne).not.toHaveBeenCalled();
});
it("publishes through canonical helpers and becomes a no-op on retry", async () => {
  const original = source("manager", {
    scheduler: ["get_schedule"],
    github: true,
  });
  original.interrupt_on = {
    scheduler: { get_schedule: true },
    builtin: { request_user_input: true },
  };
  documents = [original];
  jest
    .mocked(prepareAgentExecution)
    .mockResolvedValue({ version: 4, revision: 4 });
  expect(await migrateSchedulerAgentTools()).toBe(1);
  expect(jest.mocked(prepareAgentExecution).mock.calls[0][0]).toMatchObject({
    allowed_tools: { autonomous: ["get_task"], github: true },
    interrupt_on: {
      autonomous: { get_task: true },
      builtin: { request_user_input: true },
    },
  });
  expect(documents[0]).toMatchObject({
    owner_id: original.owner_id,
    owner_team_slug: original.owner_team_slug,
    visibility: original.visibility,
    system_prompt: original.system_prompt,
    execution_blueprint_version: 4,
  });
  expect(Date.parse(documents[0].updated_at)).toBeGreaterThan(
    Date.parse(original.updated_at),
  );
  expect(reconcileAgentRelationships).toHaveBeenCalledWith({
    agentId: "manager",
    previousAllowedTools: original.allowed_tools,
    nextAllowedTools: { autonomous: ["get_task"], github: true },
  });
  expect(await migrateSchedulerAgentTools()).toBe(0);
  expect(updateOne).toHaveBeenCalledTimes(1);
});
it("reconciles to committed data after a lost Mongo write acknowledgement", async () => {
  documents = [source("manager", { scheduler: ["get_schedule"] })];
  updateOne.mockImplementationOnce(async (_filter, update) => {
    documents[0] = { ...documents[0], ...update.$set };
    throw new Error("Acknowledgement lost");
  });
  await expect(migrateSchedulerAgentTools()).rejects.toThrow(
    "Acknowledgement lost",
  );
  expect(
    jest.mocked(reconcileAgentRelationships).mock.calls.at(-1)?.[0]
      .nextAllowedTools,
  ).toEqual({ autonomous: ["get_task"] });
  expect(await migrateSchedulerAgentTools()).toBe(0);
});

it.each([undefined, "false", "0", "off"])(
  "does nothing without explicit cutover opt-in (%p)",
  async (enabled) => {
    if (enabled === undefined) delete process.env.SCHEDULER_MIGRATION_ENABLED;
    else process.env.SCHEDULER_MIGRATION_ENABLED = enabled;
    expect(await migrateSchedulerAgentTools()).toBe(0);
    expect(getCollection).not.toHaveBeenCalled();
  },
);
it.each(["1", "ON", "t", "True", "Y", " yes "])(
  "uses the backend's truthy migration flag (%p)",
  async (enabled) => {
    process.env.SCHEDULER_MIGRATION_ENABLED = enabled;
    expect(await migrateSchedulerAgentTools()).toBe(0);
    expect(getCollection).toHaveBeenCalled();
  },
);

it("disables only legacy catalog selection after converting every client", async () => {
  const oldServer = {
    ...native,
    _id: "scheduler",
    endpoint: "https://gateway.example.test/mcp/scheduler",
  };
  catalog = [native, oldServer];
  documents = [source("manager", { scheduler: ["get_schedule"] })];
  await migrateSchedulerAgentTools();
  expect(documents[0].allowed_tools).toEqual({ autonomous: ["get_task"] });
  expect(catalog.find((server) => server._id === "scheduler")?.enabled).toBe(
    false,
  );
  expect(catalog.find((server) => server._id === "autonomous")).toEqual(native);
  expect(updateCatalog).toHaveBeenCalledTimes(1);
  expect(await migrateSchedulerAgentTools()).toBe(0);
  expect(updateCatalog).toHaveBeenCalledTimes(1);
});
it("finishes catalog disablement after a retry when agent conversion already committed", async () => {
  catalog = [
    native,
    {
      ...native,
      _id: "scheduler",
      endpoint: "https://gateway.example.test/mcp/scheduler",
    },
  ];
  documents = [source("manager", { autonomous: ["get_task"] })];
  expect(await migrateSchedulerAgentTools()).toBe(0);
  expect(catalog.find((server) => server._id === "scheduler")?.enabled).toBe(
    false,
  );
});
it("leaves legacy catalog settings unchanged when optional native MCP is unavailable and unused", async () => {
  const oldServer = {
    ...native,
    _id: "scheduler",
    endpoint: "https://gateway.example.test/mcp/scheduler",
  };
  catalog = [oldServer];
  expect(await migrateSchedulerAgentTools()).toBe(0);
  expect(updateCatalog).not.toHaveBeenCalled();
  expect(catalog).toEqual([oldServer]);
});

it.each(["__proto__", "constructor", "toString"])(
  "rejects unknown inherited property names as tools (%s)",
  (tool) => {
    expect(() =>
      migrateSchedulerToolSelection(
        { scheduler: [tool] },
        legacy,
        "autonomous",
      ),
    ).toThrow("no Autonomous equivalent");
  },
);

it("publishes a seeded platform agent using its existing system owner without assigning a user identity", async () => {
  process.env.HARNESS_ENGINE_DEEP_AGENTS_ENABLED = "true";
  const seeded = {
    ...source("seeded-manager", { scheduler: ["get_schedule"] }),
    owner_id: "system",
    config_driven: true,
  };
  delete seeded.owner_subject;
  documents = [seeded];
  jest
    .mocked(prepareAgentExecution)
    .mockResolvedValue({ version: 8, revision: 8 });
  expect(await migrateSchedulerAgentTools()).toBe(1);
  expect(prepareAgentExecution).toHaveBeenCalledWith(
    expect.objectContaining({
      _id: seeded._id,
      owner_id: "system",
      allowed_tools: { autonomous: ["get_task"] },
    }),
    "system",
  );
  expect(documents[0].owner_id).toBe("system");
  expect(documents[0]).not.toHaveProperty("owner_subject");
  expect(documents[0].execution_blueprint_version).toBe(8);
  expect(
    jest.mocked(reconcileAgentRelationships).mock.calls[0][0],
  ).not.toHaveProperty("ownerSubject");
});

it("publishes legacy user-owned agents as a platform migration without changing their identity", async () => {
  process.env.HARNESS_ENGINE_DEEP_AGENTS_ENABLED = "true";
  const owned = source("owned-manager", { scheduler: ["get_schedule"] });
  delete owned.owner_subject;
  documents = [owned];
  expect(await migrateSchedulerAgentTools()).toBe(1);
  expect(prepareAgentExecution).toHaveBeenCalledWith(
    expect.objectContaining({ owner_id: owned.owner_id, allowed_tools: { autonomous: ["get_task"] } }),
    "system",
  );
  expect(documents[0].owner_id).toBe(owned.owner_id);
  expect(documents[0]).not.toHaveProperty("owner_subject");
  expect(jest.mocked(reconcileAgentRelationships).mock.calls[0][0]).not.toHaveProperty("ownerSubject");
});
