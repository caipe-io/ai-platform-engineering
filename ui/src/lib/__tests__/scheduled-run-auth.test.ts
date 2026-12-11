/**
 * @jest-environment node
 */

const mockGetCollection = jest.fn();
const mockFindUserIdByEmail = jest.fn();

jest.mock("@/lib/mongodb", () => ({
  getCollection: (...args: unknown[]) => mockGetCollection(...args),
  isMongoDBConfigured: true,
}));

jest.mock("@/lib/rbac/keycloak-admin", () => ({
  findUserIdByEmail: (...args: unknown[]) => mockFindUserIdByEmail(...args),
}));

import {
  isSchedulerTokenConfigured,
  isSchedulerTokenValid,
  resolveScheduledRunContext,
} from "../scheduled-run-auth";

const originalEnv = process.env;
const PRIVATE_SCHEDULER_TOKEN = "private-scheduler-token-for-example";

describe("scheduled-run-auth", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...originalEnv,
      SCHEDULER_SERVICE_TOKEN: PRIVATE_SCHEDULER_TOKEN,
      CAIPE_SCHEDULER_SERVICE_TOKEN: "",
    };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it("validates the scheduler token exactly", () => {
    expect(isSchedulerTokenConfigured()).toBe(true);
    expect(isSchedulerTokenValid(PRIVATE_SCHEDULER_TOKEN)).toBe(true);
    expect(isSchedulerTokenValid("private-scheduler-token-for-examplf")).toBe(false);
    expect(isSchedulerTokenValid("short")).toBe(false);
    expect(isSchedulerTokenValid(null)).toBe(false);
  });

  it.each(["", "short", "caipe-scheduler-local-token", "dev-only-not-a-real-token"])(
    "rejects public or weak configured scheduler token %p",
    (token) => {
      process.env.SCHEDULER_SERVICE_TOKEN = token;
      expect(isSchedulerTokenConfigured()).toBe(false);
      expect(isSchedulerTokenValid(token)).toBe(false);
    },
  );

  it("resolves owner and agent only from the persisted schedule", async () => {
    const findOne = jest.fn().mockResolvedValue({
      schedule_id: "sched_123",
      owner_user_id: "owner@example.com",
      agent_id: "agent-persisted",
      title: "Daily platform report",
      message_template: "Run the report",
      attributes: { report: "daily" },
    });
    mockGetCollection.mockResolvedValue({ findOne });
    mockFindUserIdByEmail.mockResolvedValue("owner-sub");

    await expect(resolveScheduledRunContext("sched_123")).resolves.toEqual({
      sub: "owner-sub",
      email: "owner@example.com",
      agentId: "agent-persisted",
      scheduleTitle: "Daily platform report",
      message: "Run the report\n\nSCHEDULED_RUN_METADATA\nschedule_id=sched_123\nrun_type=recurring",
      attributes: { report: "daily" },
      runType: "recurring",
      oneOffRunId: null,
      retryNum: null,
      retryLimit: null,
      retryReason: null,
      oneOffMetadata: {},
    });
    expect(findOne).toHaveBeenCalledWith({ schedule_id: "sched_123" });
    expect(mockFindUserIdByEmail).toHaveBeenCalledWith("owner@example.com");
  });

  it("uses the immutable persisted owner subject without an email lookup", async () => {
    mockGetCollection.mockResolvedValue({
      findOne: jest.fn().mockResolvedValue({
        schedule_id: "sched_123",
        owner_sub: "owner-sub",
        owner_user_id: "owner@example.com",
        agent_id: "agent-persisted",
        message_template: "Run the report",
      }),
    });

    await expect(resolveScheduledRunContext("sched_123")).resolves.toEqual({
      sub: "owner-sub",
      email: "owner@example.com",
      agentId: "agent-persisted",
      scheduleTitle: null,
      message: "Run the report\n\nSCHEDULED_RUN_METADATA\nschedule_id=sched_123\nrun_type=recurring",
      attributes: {},
      runType: "recurring",
      oneOffRunId: null,
      retryNum: null,
      retryLimit: null,
      retryReason: null,
      oneOffMetadata: {},
    });
    expect(mockFindUserIdByEmail).not.toHaveBeenCalled();
  });

  it("fails closed when the persisted schedule has no agent", async () => {
    mockGetCollection.mockResolvedValue({
      findOne: jest.fn().mockResolvedValue({
        schedule_id: "sched_123",
        owner_user_id: "owner@example.com",
      }),
    });

    await expect(resolveScheduledRunContext("sched_123")).resolves.toBeNull();
    expect(mockFindUserIdByEmail).not.toHaveBeenCalled();
  });

  it("resolves an active one-off message only from its persisted record", async () => {
    const scheduleFindOne = jest.fn().mockResolvedValue({
      schedule_id: "sched_123",
      owner_sub: "owner-sub",
      owner_user_id: "owner@example.com",
      agent_id: "agent-persisted",
      message_template: "Parent message",
      attributes: { report: "daily" },
    });
    const oneOffFindOne = jest.fn().mockResolvedValue({
      one_off_run_id: "oneoff_456",
      schedule_id: "sched_123",
      owner_sub: "owner-sub",
      owner_user_id: "owner@example.com",
      status: "claimed",
      message_template: "Persisted one-off message",
      retry_num: 2,
      retry_limit: 4,
      reason: "upstream_not_ready",
      metadata: { zeta: 2, alpha: { second: 2, first: 1 } },
    });
    mockGetCollection.mockImplementation(async (name: string) => ({
      findOne: name === "schedules" ? scheduleFindOne : oneOffFindOne,
    }));

    await expect(
      resolveScheduledRunContext("sched_123", "oneoff_456"),
    ).resolves.toEqual(expect.objectContaining({
      message: "Persisted one-off message\n\nSCHEDULED_RUN_METADATA\nschedule_id=sched_123\nrun_type=one_off\none_off_run_id=oneoff_456\nretry_num=2\nretry_limit=4\nretry_reason=upstream_not_ready\none_off_metadata_json={\"alpha\":{\"first\":1,\"second\":2},\"zeta\":2}",
      runType: "one_off",
      oneOffRunId: "oneoff_456",
      oneOffMetadata: { zeta: 2, alpha: { second: 2, first: 1 } },
    }));
    expect(oneOffFindOne).toHaveBeenCalledWith({
      one_off_run_id: "oneoff_456",
      schedule_id: "sched_123",
    });
  });

  it("fails closed when a requested one-off run is not active", async () => {
    mockGetCollection.mockImplementation(async (name: string) => ({
      findOne: name === "schedules"
        ? jest.fn().mockResolvedValue({
            schedule_id: "sched_123",
            owner_sub: "owner-sub",
            owner_user_id: "owner@example.com",
            agent_id: "agent-persisted",
            message_template: "Parent message",
          })
        : jest.fn().mockResolvedValue({
            one_off_run_id: "oneoff_456",
            schedule_id: "sched_123",
            status: "succeeded",
          }),
    }));

    await expect(
      resolveScheduledRunContext("sched_123", "oneoff_456"),
    ).resolves.toBeNull();
    expect(mockFindUserIdByEmail).not.toHaveBeenCalled();
  });
});
