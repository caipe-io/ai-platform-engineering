/** @jest-environment node */

const findAgent = jest.fn();
const replaceAgent = jest.fn();
const catalog = jest.fn();
const findServer = jest.fn();
const replaceServer = jest.fn();
jest.mock("@/lib/mongodb", () => ({
  isMongoDBConfigured: true,
  getCollection: jest.fn(async (name: string) => name === "dynamic_agents"
    ? { findOne: findAgent, replaceOne: replaceAgent }
    : { find: () => ({ toArray: catalog }), findOne: findServer, replaceOne: replaceServer }),
}));
jest.mock("@/lib/rbac/openfga-agent-tools", () => ({ reconcileAgentRelationships: jest.fn() }));
jest.mock("@/lib/rbac/unlinked-service-account", () => ({ resolveUnlinkedServiceAccountSub: jest.fn() }));
jest.mock("@/lib/harness-agent-publication", () => ({ prepareAgentExecution: jest.fn() }));

import { seedAgents, seedMCPServers } from "../seed-config";
import { reconcileAgentRelationships } from "@/lib/rbac/openfga-agent-tools";
import { prepareAgentExecution } from "@/lib/harness-agent-publication";

const originalFlag = process.env.SCHEDULER_MIGRATION_ENABLED;
const reject = { allowed_decisions: ["reject"] };
beforeEach(() => {
  jest.clearAllMocks();
  catalog.mockResolvedValue([]);
  jest.mocked(prepareAgentExecution).mockResolvedValue(null);
});
afterEach(() => {
  if (originalFlag === undefined) delete process.env.SCHEDULER_MIGRATION_ENABLED;
  else process.env.SCHEDULER_MIGRATION_ENABLED = originalFlag;
});

it.each(["false", undefined])("keeps completed native bindings when reseeded with migration disabled (%p)", async (flag) => {
  if (flag === undefined) delete process.env.SCHEDULER_MIGRATION_ENABLED;
  else process.env.SCHEDULER_MIGRATION_ENABLED = flag;
  findAgent.mockResolvedValue({
    _id: "seeded", created_at: "2026-01-01T00:00:00Z", config_driven: true,
    allowed_tools: { autonomous: ["get_task"], github: ["old_tool"] },
    interrupt_on: { autonomous: { get_task: reject }, github: { "*": true } },
  });
  await seedAgents([{
    id: "seeded", name: "Updated name", system_prompt: "Updated instructions",
    allowed_tools: { scheduler: ["get_schedule"], github: ["new_tool"] },
    interrupt_on: { scheduler: { get_schedule: reject }, github: { new_tool: true } },
  }]);
  expect(replaceAgent).toHaveBeenCalledWith({ _id: "seeded" }, expect.objectContaining({
    name: "Updated name", system_prompt: "Updated instructions",
    allowed_tools: { autonomous: ["get_task"], github: ["new_tool"] },
    interrupt_on: { autonomous: { get_task: reject }, github: { new_tool: true } },
  }), { upsert: true });
  expect(reconcileAgentRelationships).toHaveBeenCalledWith(expect.objectContaining({
    nextAllowedTools: { autonomous: ["get_task"], github: ["new_tool"] },
  }));
});

it("recognizes configured Scheduler and Autonomous aliases", async () => {
  catalog.mockResolvedValue([
    { _id: "old-jobs", endpoint: "https://gateway.example.test/mcp/scheduler" },
    { _id: "new-jobs", endpoint: "https://gateway.example.test/mcp/autonomous" },
  ]);
  findAgent.mockResolvedValue({ _id: "seeded", allowed_tools: { "new-jobs": ["get_task"] } });
  await seedAgents([{ id: "seeded", allowed_tools: { "old-jobs": ["get_schedule"] } }]);
  expect(replaceAgent).toHaveBeenCalledWith({ _id: "seeded" }, expect.objectContaining({
    allowed_tools: { "new-jobs": ["get_task"] },
  }), { upsert: true });
});

it("converts unchanged mixed-provider YAML without dropping native tools or approvals", async () => {
  process.env.SCHEDULER_MIGRATION_ENABLED = "false";
  findAgent.mockResolvedValue({
    _id: "seeded", allowed_tools: { autonomous: ["get_task", "list_agents"] },
    interrupt_on: { autonomous: { get_task: reject } },
  });
  await seedAgents([{
    id: "seeded", allowed_tools: { scheduler: ["get_schedule"], autonomous: ["list_agents"], github: true },
    interrupt_on: { scheduler: { get_schedule: reject }, autonomous: { list_agents: true } },
  }]);
  expect(replaceAgent).toHaveBeenCalledWith({ _id: "seeded" }, expect.objectContaining({
    allowed_tools: { autonomous: ["list_agents", "get_task"], github: true },
    interrupt_on: { autonomous: { get_task: reject, list_agents: true } },
  }), { upsert: true });
});

it("keeps an explicit disabled native binding disabled in mixed-provider YAML", async () => {
  findAgent.mockResolvedValue({ _id: "seeded", allowed_tools: { autonomous: false } });
  await seedAgents([{ id: "seeded", allowed_tools: { scheduler: ["get_schedule"], autonomous: false } }]);
  expect(replaceAgent).toHaveBeenCalledWith({ _id: "seeded" }, expect.objectContaining({
    allowed_tools: { autonomous: false },
  }), { upsert: true });
});

it("does not publish an unchanged native scheduling seed", async () => {
  findAgent.mockResolvedValue({
    _id: "seeded", allowed_tools: { autonomous: ["get_task"] },
    interrupt_on: { autonomous: { get_task: reject } }, execution_blueprint_version: 3,
  });
  await seedAgents([{
    id: "seeded", allowed_tools: { autonomous: ["get_task"] },
    interrupt_on: { autonomous: { get_task: reject } },
  }]);
  expect(prepareAgentExecution).not.toHaveBeenCalled();
});

it("does not republish unrelated non-native harness agents", async () => {
  findAgent.mockResolvedValue({
    _id: "seeded", allowed_tools: { autonomous: ["get_task"] },
    execution_harness_id: "other-harness", execution_blueprint_version: 3,
  });
  await seedAgents([{ id: "seeded", allowed_tools: { autonomous: ["list_tasks"] } }]);
  expect(prepareAgentExecution).not.toHaveBeenCalled();
  expect(replaceAgent).toHaveBeenCalledWith({ _id: "seeded" }, expect.objectContaining({
    execution_harness_id: "other-harness", execution_blueprint_version: 3,
  }), { upsert: true });
});

it("publishes seeded native tool and policy changes before storing the new version", async () => {
  findAgent.mockResolvedValue({
    _id: "seeded", allowed_tools: { autonomous: ["get_task"] },
    execution_harness_id: "dynamic_agents", execution_blueprint_version: 3,
  });
  jest.mocked(prepareAgentExecution).mockImplementation(async (agent) => {
    expect(replaceAgent).not.toHaveBeenCalled();
    expect(agent).toEqual(expect.objectContaining({
      allowed_tools: { autonomous: ["list_tasks"] },
      interrupt_on: { autonomous: { list_tasks: reject } },
      execution_harness_id: "dynamic_agents",
    }));
    return { version: 4, revision: 7 };
  });
  await seedAgents([{
    id: "seeded", allowed_tools: { autonomous: ["list_tasks"] },
    interrupt_on: { autonomous: { list_tasks: reject } },
  }]);
  expect(prepareAgentExecution).toHaveBeenCalledWith(expect.anything(), "system");
  expect(replaceAgent).toHaveBeenCalledWith({ _id: "seeded" }, expect.objectContaining({
    execution_harness_id: "dynamic_agents", execution_blueprint_version: 4,
  }), { upsert: true });
});

it("keeps the existing published agent unchanged when publication fails", async () => {
  findAgent.mockResolvedValue({
    _id: "seeded", allowed_tools: { autonomous: ["get_task"] },
    execution_blueprint_version: 3,
  });
  jest.mocked(prepareAgentExecution).mockRejectedValue(new Error("publication unavailable"));
  await expect(seedAgents([{ id: "seeded", allowed_tools: { autonomous: ["list_tasks"] } }]))
    .rejects.toThrow("publication unavailable");
  expect(replaceAgent).not.toHaveBeenCalled();
});

it("retains the saved pointer when native harness execution is disabled", async () => {
  findAgent.mockResolvedValue({
    _id: "seeded", allowed_tools: { autonomous: ["get_task"] },
    execution_harness_id: "dynamic_agents", execution_blueprint_version: 3,
  });
  await seedAgents([{ id: "seeded", allowed_tools: { autonomous: ["list_tasks"] } }]);
  expect(replaceAgent).toHaveBeenCalledWith({ _id: "seeded" }, expect.objectContaining({
    execution_harness_id: "dynamic_agents", execution_blueprint_version: 3,
  }), { upsert: true });
});

it("keeps seeding an unmigrated legacy client normally", async () => {
  findAgent.mockResolvedValue({ _id: "seeded", allowed_tools: { scheduler: ["list_schedules"] } });
  await seedAgents([{ id: "seeded", allowed_tools: { scheduler: ["get_schedule"] } }]);
  expect(replaceAgent).toHaveBeenCalledWith({ _id: "seeded" }, expect.objectContaining({
    allowed_tools: { scheduler: ["get_schedule"] },
  }), { upsert: true });
});

it("honors an explicit YAML removal of scheduling tools", async () => {
  findAgent.mockResolvedValue({ _id: "seeded", allowed_tools: { autonomous: ["get_task"] } });
  await seedAgents([{ id: "seeded", allowed_tools: { github: true } }]);
  expect(replaceAgent).toHaveBeenCalledWith({ _id: "seeded" }, expect.objectContaining({
    allowed_tools: { github: true },
  }), { upsert: true });
});

it("does not retain access explicitly disabled in legacy YAML", async () => {
  findAgent.mockResolvedValue({ _id: "seeded", allowed_tools: { autonomous: ["get_task"] } });
  await seedAgents([{ id: "seeded", allowed_tools: { scheduler: false, github: true } }]);
  expect(replaceAgent).toHaveBeenCalledWith({ _id: "seeded" }, expect.objectContaining({
    allowed_tools: { github: true },
  }), { upsert: true });
});

it("keeps saved native approval restrictions absent from legacy YAML", async () => {
  findAgent.mockResolvedValue({
    _id: "seeded", allowed_tools: { autonomous: ["get_task"] },
    interrupt_on: { autonomous: { get_task: reject } },
  });
  await seedAgents([{ id: "seeded", allowed_tools: { scheduler: ["get_schedule"] } }]);
  expect(replaceAgent).toHaveBeenCalledWith({ _id: "seeded" }, expect.objectContaining({
    interrupt_on: { autonomous: { get_task: reject } },
  }), { upsert: true });
});

it("rejects approval conflicts before replacing a migrated seeded agent", async () => {
  findAgent.mockResolvedValue({
    _id: "seeded", allowed_tools: { autonomous: ["get_task"] },
    interrupt_on: { autonomous: { get_task: reject, "*": true } },
  });
  await expect(seedAgents([{
    id: "seeded", allowed_tools: { scheduler: ["get_schedule"] },
    interrupt_on: { scheduler: { get_schedule: reject } },
  }])).rejects.toThrow("Scheduler and Autonomous approval policies conflict");
  expect(replaceAgent).not.toHaveBeenCalled();
});

it.each(["scheduler", "scheduler-alias"])("keeps a disabled %s catalog entry disabled when YAML omits enabled", async (id) => {
  findServer.mockResolvedValue({ _id: id, endpoint: "https://gateway.example.test/mcp/scheduler", enabled: false });
  await seedMCPServers([{ id, name: "Updated catalog name" }]);
  expect(replaceServer).toHaveBeenCalledWith({ _id: id }, expect.objectContaining({
    enabled: false, name: "Updated catalog name",
  }), { upsert: true });
});

it.each([true, false])("honors an explicit Scheduler enabled value %p", async (enabled) => {
  findServer.mockResolvedValue({ _id: "scheduler", enabled: false });
  await seedMCPServers([{ id: "scheduler", enabled }]);
  expect(replaceServer).toHaveBeenCalledWith({ _id: "scheduler" }, expect.objectContaining({ enabled }), { upsert: true });
});

it("keeps the existing enabled-by-default behavior for other seeded providers", async () => {
  findServer.mockResolvedValue({ _id: "github", enabled: false });
  await seedMCPServers([{ id: "github" }]);
  expect(replaceServer).toHaveBeenCalledWith({ _id: "github" }, expect.objectContaining({ enabled: true }), { upsert: true });
});
