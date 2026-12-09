/** @jest-environment node */

const findAgent = jest.fn();
const replaceAgent = jest.fn();
const catalog = jest.fn();
jest.mock("@/lib/mongodb", () => ({
  isMongoDBConfigured: true,
  getCollection: jest.fn(async (name: string) => name === "dynamic_agents"
    ? { findOne: findAgent, replaceOne: replaceAgent }
    : { find: () => ({ toArray: catalog }) }),
}));
jest.mock("@/lib/rbac/openfga-agent-tools", () => ({ reconcileAgentRelationships: jest.fn() }));
jest.mock("@/lib/rbac/unlinked-service-account", () => ({ resolveUnlinkedServiceAccountSub: jest.fn() }));
jest.mock("@/lib/harness-agent-publication", () => ({ prepareAgentExecution: jest.fn() }));

import { seedAgents } from "../seed-config";
import { reconcileAgentRelationships } from "@/lib/rbac/openfga-agent-tools";

const originalFlag = process.env.SCHEDULER_MIGRATION_ENABLED;
const reject = { allowed_decisions: ["reject"] };
beforeEach(() => {
  jest.clearAllMocks();
  catalog.mockResolvedValue([]);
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
