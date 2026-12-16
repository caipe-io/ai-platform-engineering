/** @jest-environment node */

import { notificationRetentionDays, publishNotificationEvent } from "@/lib/notifications/consumer.server";
import { NOTIFICATION_EVENT_CATALOG } from "@/lib/notifications/taxonomy";

const mockGetCollection = jest.fn();
const mockEnqueueNotification = jest.fn();

jest.mock("@/lib/mongodb", () => ({
  getCollection: (...args: unknown[]) => mockGetCollection(...args),
}));

jest.mock("@/lib/notifications/delivery.server", () => ({
  enqueueNotification: (...args: unknown[]) => mockEnqueueNotification(...args),
}));

const validEnvelope = {
  id: "evt-1",
  type: "workflow.completed",
  version: 1,
  occurred_at: "2026-10-14T10:00:00Z",
  resource: { type: "workflow_run", id: "run-1" },
  attempt_id: "attempt-1",
  recipient_subject: "subject-1",
  recipient_email: "test-user@example.com",
  correlation_id: "corr-1",
  data: {
    status: "completed",
    title: "Workflow finished",
    summary: "Daily report completed.",
    href: "/workflows/run-1",
  },
};

beforeEach(() => {
  jest.clearAllMocks();
  mockEnqueueNotification.mockResolvedValue(undefined);
  mockGetCollection.mockResolvedValue({
    findOne: jest.fn().mockResolvedValue(null),
  });
});

describe("publishNotificationEvent", () => {
  it("queues durable channel delivery using the catalog severity and a deterministic key", async () => {
    const outcome = await publishNotificationEvent(validEnvelope);

    expect(outcome).toBe("queued");
    expect(mockEnqueueNotification).toHaveBeenCalledWith({
      id: "workflow.completed:workflow_run:run-1:attempt-1:subject-1",
      sourceId: "platform",
      recipient: { subject: "subject-1", email: "test-user@example.com" },
      title: "Workflow finished",
      message: "Daily report completed.",
      href: "/workflows/run-1",
      severity: NOTIFICATION_EVENT_CATALOG["workflow.completed"].severity,
      sourceLabel: "workflow",
      correlationKey: "corr-1",
      eventType: "workflow.completed",
      retentionDays: 90,
    });
  });

  it("skips delivery when the recipient turned the event off", async () => {
    mockGetCollection.mockResolvedValue({
      findOne: jest.fn().mockResolvedValue({
        notification_preferences: { categories: { workflow: false } },
      }),
    });

    const outcome = await publishNotificationEvent(validEnvelope);

    expect(outcome).toBe("disabled");
    expect(mockEnqueueNotification).not.toHaveBeenCalled();
  });

  it("does not let one user's preferences affect another user", async () => {
    const findOne = jest.fn().mockResolvedValue(null);
    mockGetCollection.mockResolvedValue({ findOne });

    await publishNotificationEvent(validEnvelope);

    expect(findOne).toHaveBeenCalledWith(
      { user_id: "test-user@example.com" },
      { projection: { notification_preferences: 1 } },
    );
  });

  it("keys preferences by email and the inbox audience by subject", async () => {
    const findOne = jest.fn().mockResolvedValue(null);
    mockGetCollection.mockResolvedValue({ findOne });

    await publishNotificationEvent(validEnvelope);

    expect(findOne).toHaveBeenCalledWith(
      { user_id: "test-user@example.com" },
      expect.anything(),
    );
    expect(mockEnqueueNotification).toHaveBeenCalledWith(
      expect.objectContaining({ recipient: { subject: "subject-1", email: "test-user@example.com" } }),
    );
  });

  it("rejects an envelope with no recipient email", async () => {
    const outcome = await publishNotificationEvent({
      ...validEnvelope,
      recipient_email: undefined,
    });
    expect(outcome).toBe("invalid");
    expect(mockEnqueueNotification).not.toHaveBeenCalled();
  });

  it("is a no-op when the operator disables event notifications", async () => {
    const previous = process.env.NOTIFICATION_EVENTS_ENABLED;
    process.env.NOTIFICATION_EVENTS_ENABLED = "false";
    try {
      const outcome = await publishNotificationEvent(validEnvelope);
      expect(outcome).toBe("disabled");
      expect(mockGetCollection).not.toHaveBeenCalled();
      expect(mockEnqueueNotification).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.NOTIFICATION_EVENTS_ENABLED;
      else process.env.NOTIFICATION_EVENTS_ENABLED = previous;
    }
  });

  it("returns invalid without touching storage for a malformed envelope", async () => {
    const outcome = await publishNotificationEvent({ ...validEnvelope, type: "unknown.event" });

    expect(outcome).toBe("invalid");
    expect(mockGetCollection).not.toHaveBeenCalled();
    expect(mockEnqueueNotification).not.toHaveBeenCalled();
  });

  it("never throws when storage fails, so the producing job is unaffected", async () => {
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
    mockEnqueueNotification.mockRejectedValue(new Error("mongo unavailable"));

    await expect(publishNotificationEvent(validEnvelope)).resolves.toBe("failed");
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });
});

describe("notification retention", () => {
  const previous = process.env.NOTIFICATION_RETENTION_DAYS;
  afterEach(() => {
    if (previous === undefined) delete process.env.NOTIFICATION_RETENTION_DAYS;
    else process.env.NOTIFICATION_RETENTION_DAYS = previous;
  });

  it("defaults to 90 days", () => {
    delete process.env.NOTIFICATION_RETENTION_DAYS;
    expect(notificationRetentionDays()).toBe(90);
  });

  it("uses a configured number of days", () => {
    process.env.NOTIFICATION_RETENTION_DAYS = "30";
    expect(notificationRetentionDays()).toBe(30);
  });

  it("keeps entries forever when set to 0", () => {
    process.env.NOTIFICATION_RETENTION_DAYS = "0";
    expect(notificationRetentionDays()).toBeUndefined();
  });

  it.each(["abc", "-5", "1.5", "99999", ""])("falls back to the default for %p", (value) => {
    process.env.NOTIFICATION_RETENTION_DAYS = value;
    expect(notificationRetentionDays()).toBe(90);
  });

  it("passes the configured retention to the inbox write", async () => {
    process.env.NOTIFICATION_RETENTION_DAYS = "7";
    await publishNotificationEvent(validEnvelope);
    expect(mockEnqueueNotification).toHaveBeenCalledWith(expect.objectContaining({ retentionDays: 7 }));
  });
});
