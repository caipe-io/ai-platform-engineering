/** @jest-environment node */
import { getCoordinationFeatures } from "../features.server";

const mockFind = jest.fn();
jest.mock("@/lib/mongodb", () => ({ getCollection: async () => ({ findOne: mockFind }) }));
jest.mock("@/lib/platform-default-agent", () => ({ PLATFORM_CONFIG_ID: "platform_settings" }));
beforeEach(() => { jest.resetAllMocks(); delete process.env.AGENT_COORDINATION_ENABLED; delete process.env.AGENT_TEAM_HANDOFFS_ENABLED; delete process.env.AGENT_TEAM_ACTIVITY_ENABLED; delete process.env.AGENT_TEAM_SANDBOX_ENABLED; });
afterEach(() => { delete process.env.AGENT_COORDINATION_ENABLED; delete process.env.AGENT_TEAM_HANDOFFS_ENABLED; delete process.env.AGENT_TEAM_ACTIVITY_ENABLED; delete process.env.AGENT_TEAM_SANDBOX_ENABLED; });

it("stays off until an administrator enables it, and observes runtime changes without a process restart", async () => {
  mockFind.mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ agent_coordination: { team: true, activity: true } })
    .mockResolvedValueOnce({ agent_coordination: { enabled: true } })
    .mockResolvedValueOnce({ agent_coordination: { enabled: true, team: false } })
    .mockResolvedValueOnce({ agent_coordination: { enabled: false } });
  expect(await getCoordinationFeatures()).toEqual({ enabled: false, team: false, activity: false, sandbox: false });
  expect(await getCoordinationFeatures()).toEqual({ enabled: false, team: false, activity: false, sandbox: false });
  expect(await getCoordinationFeatures()).toEqual({ enabled: true, team: true, activity: true, sandbox: false });
  expect(await getCoordinationFeatures()).toEqual({ enabled: true, team: false, activity: true, sandbox: false });
  expect(await getCoordinationFeatures()).toEqual({ enabled: false, team: false, activity: false, sandbox: false });
});
it("treats deployment disables as ceilings, including when runtime settings enable everything", async () => {
  mockFind.mockResolvedValue({ agent_coordination: { enabled: true, team: true, activity: true } });
  process.env.AGENT_TEAM_HANDOFFS_ENABLED = "false";
  expect(await getCoordinationFeatures()).toEqual({ enabled: true, team: false, activity: true, sandbox: false });
  process.env.AGENT_COORDINATION_ENABLED = "false";
  expect(await getCoordinationFeatures()).toEqual({ enabled: false, team: false, activity: false, sandbox: false });
});
it("fails closed if runtime settings cannot be read", async () => {
  mockFind.mockRejectedValue(new Error("Database unavailable"));
  await expect(getCoordinationFeatures()).rejects.toThrow("Database unavailable");
});
it("restores Classic presentation independently without disabling coordination", async () => {
  mockFind.mockResolvedValue({ agent_coordination: { enabled: true, activity: false } });
  expect(await getCoordinationFeatures()).toEqual({ enabled: true, team: true, activity: false, sandbox: false });
  mockFind.mockResolvedValue({ agent_coordination: { enabled: true, activity: true } });
  process.env.AGENT_TEAM_ACTIVITY_ENABLED = "false";
  expect(await getCoordinationFeatures()).toEqual({ enabled: true, team: true, activity: false, sandbox: false });
});
it("keeps sandbox teammates off until turned on, and under the deployment ceiling", async () => {
  mockFind.mockResolvedValueOnce({ agent_coordination: { enabled: true } })
    .mockResolvedValueOnce({ agent_coordination: { enabled: true, sandbox: true } })
    .mockResolvedValueOnce({ agent_coordination: { enabled: false, sandbox: true } });
  expect((await getCoordinationFeatures()).sandbox).toBe(false);
  expect((await getCoordinationFeatures()).sandbox).toBe(true);
  expect((await getCoordinationFeatures()).sandbox).toBe(false);
  mockFind.mockResolvedValue({ agent_coordination: { enabled: true, sandbox: true } });
  process.env.AGENT_TEAM_SANDBOX_ENABLED = "false";
  expect(await getCoordinationFeatures()).toEqual({ enabled: true, team: true, activity: true, sandbox: false });
});
