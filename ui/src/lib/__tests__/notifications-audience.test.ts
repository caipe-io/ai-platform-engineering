/** @jest-environment node */

import { resolveRecipients } from "@/lib/notifications/audience.server";
import { publishNotificationRequest } from "@/lib/notifications/fanout.server";
import { parseNotificationEventRequest } from "@/lib/notifications/request";

const mockFind = jest.fn();
const mockReadTuples = jest.fn();
const mockPublishEvent = jest.fn();
const mockFollowers = jest.fn();

jest.mock("@/lib/notifications/resource-follows.server", () => ({
  listResourceFollowerSubjects: (...args: unknown[]) => mockFollowers(...args),
  ingestionSourceName: async () => "Example source",
}));

jest.mock("@/lib/mongodb", () => ({
  getCollection: async () => ({
    find: (...args: unknown[]) => ({ toArray: async () => mockFind(...args) }),
  }),
}));

jest.mock("@/lib/rbac/openfga", () => ({
  readOpenFgaTuples: (...args: unknown[]) => mockReadTuples(...args),
}));

jest.mock("@/lib/rbac/organization", () => ({
  organizationObjectId: () => "organization:primary",
}));

jest.mock("@/lib/notifications/consumer.server", () => ({
  publishNotificationEvent: (...args: unknown[]) => mockPublishEvent(...args),
}));

const baseEvent = {
  id: "evt-1",
  type: "ingestion.completed",
  version: 1,
  occurred_at: "2026-10-14T10:00:00Z",
  resource: { type: "datasource", id: "datasource-example" },
  attempt_id: "job-1",
  data: { status: "completed", title: "Ingestion finished", summary: "Example source indexed." },
};

const alice = { email: "alice@example.com", keycloak_sub: "sub-alice" };
const bob = { email: "bob@example.com", metadata: { keycloak_sub: "sub-bob" } };

type UserRow = {
  email: string;
  keycloak_sub?: string;
  metadata?: { keycloak_sub?: string };
};
type UserFieldFilter = {
  email?: { $in: RegExp[] };
  keycloak_sub?: { $in: string[] };
  "metadata.keycloak_sub"?: { $in: string[] };
};

function useUserRecords(...records: UserRow[]) {
  mockFind.mockImplementation(async (query: UserFieldFilter & { $or?: UserFieldFilter[] }) =>
    records.filter((user) => (query.$or ?? [query]).some((clause) =>
      clause.email?.$in.some((pattern) => pattern.test(user.email)) ||
      (user.keycloak_sub && clause.keycloak_sub?.$in.includes(user.keycloak_sub)) ||
      (user.metadata?.keycloak_sub && clause["metadata.keycloak_sub"]?.$in.includes(user.metadata.keycloak_sub)),
    )),
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  useUserRecords(alice, bob);
  mockReadTuples.mockResolvedValue({ tuples: [] });
  mockPublishEvent.mockResolvedValue("delivered");
});

describe("notification event request", () => {
  it("accepts an explicit recipient list", () => {
    const result = parseNotificationEventRequest({
      ...baseEvent,
      recipients: [{ email: "alice@example.com" }, { subject: "sub-bob" }],
    });
    expect(result.ok).toBe(true);
    if (result.ok === false) return;
    expect(result.request.recipients).toHaveLength(2);
    expect(result.request.includeOrgAdmins).toBe(false);
  });

  it("accepts org admins alone", () => {
    expect(parseNotificationEventRequest({ ...baseEvent, include_org_admins: true }).ok).toBe(true);
  });

  it("still accepts the single recipient pair as a one-person list", () => {
    const result = parseNotificationEventRequest({
      ...baseEvent,
      recipient_subject: "sub-alice",
      recipient_email: "alice@example.com",
    });
    expect(result.ok).toBe(true);
    if (result.ok === false) return;
    expect(result.request.recipients).toEqual([{ subject: "sub-alice", email: "alice@example.com" }]);
  });

  it("rejects a request with no audience", () => {
    expect(parseNotificationEventRequest(baseEvent).ok).toBe(false);
    expect(parseNotificationEventRequest({ ...baseEvent, recipients: [] }).ok).toBe(false);
  });

  it("rejects more than 50 recipients", () => {
    const recipients = Array.from({ length: 51 }, (_, i) => ({ email: `user${i}@example.com` }));
    expect(parseNotificationEventRequest({ ...baseEvent, recipients }).ok).toBe(false);
  });

  it("rejects malformed recipients and flags", () => {
    expect(parseNotificationEventRequest({ ...baseEvent, recipients: [{}] }).ok).toBe(false);
    expect(parseNotificationEventRequest({ ...baseEvent, recipients: [{ email: 5 }] }).ok).toBe(false);
    expect(parseNotificationEventRequest({ ...baseEvent, recipients: "alice" }).ok).toBe(false);
    expect(parseNotificationEventRequest({ ...baseEvent, include_org_admins: "yes" }).ok).toBe(false);
  });

  it("rejects an invalid event even when the audience is valid", () => {
    const result = parseNotificationEventRequest({
      ...baseEvent,
      type: "billing.paid",
      include_org_admins: true,
    });
    expect(result.ok).toBe(false);
  });
});

describe("recipient resolution", () => {
  it("fills the missing identifier from the user records", async () => {
    const audience = await resolveRecipients(
      [{ email: "alice@example.com" }, { subject: "sub-bob" }],
      { includeOrgAdmins: false },
    );
    expect(audience.recipients).toEqual([
      { subject: "sub-alice", email: "alice@example.com" },
      { subject: "sub-bob", email: "bob@example.com" },
    ]);
    expect(audience.skipped).toBe(0);
  });

  it("rejects a pair whose subject and email belong to different users", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const audience = await resolveRecipients([{ subject: "sub-alice", email: "bob@example.com" }], {
      includeOrgAdmins: false,
    });
    expect(audience.recipients).toEqual([]);
    expect(audience.rejected).toBe(1);
    warn.mockRestore();
  });

  it("never lets a mismatched pair reach the opted-out user's inbox or preferences", async () => {
    // Bob opted out. A request names Bob's subject with Alice's email, hoping
    // the inbox goes to Bob while preferences are read from Alice.
    const audience = await resolveRecipients([{ subject: "sub-bob", email: "alice@example.com" }], {
      includeOrgAdmins: false,
    });
    expect(audience.recipients).toEqual([]);
    expect(audience.rejected).toBe(1);
  });

  it("skips a complete pair that matches no user record", async () => {
    mockFind.mockResolvedValue([]);
    const audience = await resolveRecipients([{ subject: "sub-ghost", email: "ghost@example.com" }], {
      includeOrgAdmins: false,
    });
    expect(audience.recipients).toEqual([]);
    expect(audience.skipped).toBe(1);
    expect(audience.rejected).toBe(0);
  });

  it("rejects a pair where only one half matches a user", async () => {
    const audience = await resolveRecipients([{ subject: "sub-alice", email: "ghost@example.com" }], {
      includeOrgAdmins: false,
    });
    expect(audience.recipients).toEqual([]);
    expect(audience.rejected).toBe(1);
  });

  it("takes both identifiers from the user record, not from the request casing", async () => {
    const audience = await resolveRecipients([{ subject: "sub-alice", email: "ALICE@example.com" }], {
      includeOrgAdmins: false,
    });
    expect(audience.recipients).toEqual([{ subject: "sub-alice", email: "alice@example.com" }]);
  });

  it("looks up an email-only recipient case-insensitively and matches literal punctuation", async () => {
    const matched = { email: "alice+ops@example.com", keycloak_sub: "sub-alice" };
    const similar = { email: "aliceops@example.com", keycloak_sub: "sub-similar" };
    useUserRecords(matched, similar);
    const audience = await resolveRecipients([{ email: "ALICE+OPS@EXAMPLE.COM" }], { includeOrgAdmins: false });
    expect(audience.recipients).toEqual([{ subject: "sub-alice", email: matched.email }]);
  });

  it("rejects ambiguous case-insensitive emails instead of selecting an account", async () => {
    useUserRecords(alice, { email: "ALICE@example.com", keycloak_sub: "sub-other" });
    const audience = await resolveRecipients([{ email: "alice@example.com" }], { includeOrgAdmins: false });
    expect(audience.recipients).toEqual([]);
    expect(audience.rejected).toBe(1);
  });

  it("rejects a subject shared by records with different email addresses", async () => {
    useUserRecords(alice, { ...alice, email: "previous@example.com" });
    const audience = await resolveRecipients(
      [{ subject: "sub-alice" }, { subject: "sub-alice", email: alice.email }],
      { includeOrgAdmins: false },
    );
    expect(audience).toEqual({ recipients: [], skipped: 0, rejected: 2 });
  });

  it("rejects an email-only match when another record shares its subject", async () => {
    useUserRecords(alice, bob, {
      email: "previous@example.com",
      metadata: { keycloak_sub: "sub-alice" },
    });
    const audience = await resolveRecipients(
      [{ email: alice.email }, { email: bob.email }],
      { includeOrgAdmins: false },
    );
    expect(audience).toEqual({
      recipients: [{ subject: "sub-bob", email: bob.email }],
      skipped: 0,
      rejected: 1,
    });
    expect(mockFind).toHaveBeenCalledTimes(2);
  });

  it("accepts a consistent complete pair", async () => {
    const audience = await resolveRecipients([{ subject: "sub-alice", email: "alice@example.com" }], {
      includeOrgAdmins: false,
    });
    expect(audience.recipients).toEqual([{ subject: "sub-alice", email: "alice@example.com" }]);
    expect(audience.rejected).toBe(0);
  });

  it("keeps good recipients when one entry in the request is rejected", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const audience = await resolveRecipients(
      [{ subject: "sub-alice", email: "bob@example.com" }, { email: "bob@example.com" }],
      { includeOrgAdmins: false },
    );
    expect(audience.recipients).toEqual([{ subject: "sub-bob", email: "bob@example.com" }]);
    expect(audience.rejected).toBe(1);
    warn.mockRestore();
  });

  it("skips people who cannot be resolved to both identifiers", async () => {
    mockFind.mockResolvedValue([]);
    const audience = await resolveRecipients([{ email: "stranger@example.com" }], {
      includeOrgAdmins: false,
    });
    expect(audience.recipients).toEqual([]);
    expect(audience.skipped).toBe(1);
  });

  it("de-duplicates the same person listed twice", async () => {
    const audience = await resolveRecipients(
      [{ email: "alice@example.com" }, { subject: "sub-alice" }],
      { includeOrgAdmins: false },
    );
    expect(audience.recipients).toHaveLength(1);
  });

  it("adds direct org admins and ignores team-based tuples", async () => {
    mockReadTuples.mockResolvedValue({
      tuples: [
        { key: { user: "user:sub-alice", relation: "admin", object: "organization:primary" } },
        { key: { user: "team:platform#admin", relation: "admin", object: "organization:primary" } },
      ],
    });
    const audience = await resolveRecipients([], { includeOrgAdmins: true });
    expect(audience.recipients).toEqual([{ subject: "sub-alice", email: "alice@example.com" }]);
    expect(mockReadTuples).toHaveBeenCalledWith(
      expect.objectContaining({ tuple: { relation: "admin", object: "organization:primary" } }),
    );
  });

  it("skips an org admin who has no user record", async () => {
    mockReadTuples.mockResolvedValue({
      tuples: [{ key: { user: "user:sub-unknown", relation: "admin", object: "organization:primary" } }],
    });
    mockFind.mockResolvedValue([]);
    const audience = await resolveRecipients([], { includeOrgAdmins: true });
    expect(audience.recipients).toEqual([]);
    expect(audience.skipped).toBe(1);
  });

  it("counts a person once when they are both listed and an org admin", async () => {
    mockReadTuples.mockResolvedValue({
      tuples: [{ key: { user: "user:sub-alice", relation: "admin", object: "organization:primary" } }],
    });
    const audience = await resolveRecipients([{ email: "alice@example.com" }], { includeOrgAdmins: true });
    expect(audience.recipients).toHaveLength(1);
  });
});

describe("fan-out", () => {
  const request = {
    base: baseEvent as Record<string, unknown>,
    recipients: [{ email: "alice@example.com" }, { email: "bob@example.com" }],
    includeOrgAdmins: false,
  };

  it("publishes one event per recipient with that recipient's identifiers", async () => {
    const result = await publishNotificationRequest(request);

    expect(mockPublishEvent).toHaveBeenCalledTimes(2);
    expect(mockPublishEvent).toHaveBeenCalledWith(
      expect.objectContaining({ recipient_subject: "sub-alice", recipient_email: "alice@example.com", id: "evt-1" }),
    );
    expect(mockPublishEvent).toHaveBeenCalledWith(
      expect.objectContaining({ recipient_subject: "sub-bob", recipient_email: "bob@example.com" }),
    );
    expect(result.recipients).toBe(2);
    expect(result.results.delivered).toBe(2);
  });

  it("lets each recipient's own preferences decide, so one opt-out does not block others", async () => {
    mockPublishEvent.mockResolvedValueOnce("disabled").mockResolvedValueOnce("delivered");
    const result = await publishNotificationRequest(request);
    expect(result.results.disabled).toBe(1);
    expect(result.results.delivered).toBe(1);
  });

  it("reports failures per recipient without stopping the others", async () => {
    mockPublishEvent.mockResolvedValueOnce("failed").mockResolvedValueOnce("delivered");
    const result = await publishNotificationRequest(request);
    expect(result.results.failed).toBe(1);
    expect(result.results.delivered).toBe(1);
  });

  it("reports rejected recipients and publishes nothing for them", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const result = await publishNotificationRequest({
      base: baseEvent as Record<string, unknown>,
      recipients: [{ subject: "sub-alice", email: "bob@example.com" }],
      includeOrgAdmins: false,
    });
    expect(result.rejected).toBe(1);
    expect(result.recipients).toBe(0);
    expect(mockPublishEvent).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it.each([false, true])("does not accept a partial admin audience (first page succeeded: %s)", async (firstPageSucceeded) => {
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      if (firstPageSucceeded) {
        mockReadTuples.mockResolvedValueOnce({
          tuples: [{ key: { user: "user:sub-alice" } }],
          continuationToken: "next-page",
        });
      }
      mockReadTuples.mockRejectedValueOnce(new Error("authorization unavailable"));
      const result = await publishNotificationRequest({ ...request, includeOrgAdmins: true });
      expect(result.results.failed).toBe(1);
      expect(mockPublishEvent).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it("reports one failure and publishes nothing when recipients cannot be resolved", async () => {
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
    mockFind.mockRejectedValue(new Error("mongo unavailable"));
    const result = await publishNotificationRequest(request);
    expect(result.results.failed).toBe(1);
    expect(mockPublishEvent).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });
});

it("fans ingestion events out only to the source's followers", async () => {
  mockFollowers.mockResolvedValue(["sub-bob"]);
  const parsed = parseNotificationEventRequest({
    ...baseEvent,
    resource: { type: "ingestion_source", id: "example-source" },
  });
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;

  await expect(publishNotificationRequest(parsed.request)).resolves.toMatchObject({ recipients: 1 });
  expect(mockFollowers).toHaveBeenCalledWith(
    { type: "ingestion_source", id: "example-source" },
    new Date(baseEvent.occurred_at),
  );
  expect(mockPublishEvent).toHaveBeenCalledTimes(1);
  expect(mockPublishEvent).toHaveBeenCalledWith(expect.objectContaining({
    recipient_subject: "sub-bob",
    data: expect.objectContaining({ summary: "Example source · Ingestion finished" }),
  }));
});

it("requires a single owner for autonomous events and forbids an explicit ingestion audience", () => {
  const agent = {
    ...baseEvent,
    type: "agent.failed",
    resource: { type: "autonomous_agent", id: "example-agent" },
  };
  expect(parseNotificationEventRequest(agent).ok).toBe(false);
  expect(parseNotificationEventRequest({ ...agent, recipients: [{ subject: "sub-alice" }] }).ok).toBe(true);
  expect(parseNotificationEventRequest({
    ...agent, recipients: [{ subject: "sub-alice" }, { subject: "sub-bob" }],
  }).ok).toBe(false);
  expect(parseNotificationEventRequest({
    ...baseEvent,
    resource: { type: "ingestion_source", id: "example-source" },
    include_org_admins: true,
  }).ok).toBe(false);
});
