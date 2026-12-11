/** @jest-environment node */

const mockGetCollection = jest.fn();
const mockWriteTuples = jest.fn();

jest.mock("@/lib/mongodb", () => ({
  connectToDatabase: jest.fn(),
  getCollection: (...args: unknown[]) => mockGetCollection(...args),
}));
jest.mock("@/lib/rbac/openfga", () => ({
  ...jest.requireActual("@/lib/rbac/openfga"),
  writeOpenFgaTuples: (...args: unknown[]) => mockWriteTuples(...args),
}));

import {
  AGENT_TEAM_PARTICIPANTS_CONFIRMATION,
  AGENT_TEAM_PARTICIPANTS_MIGRATION_ID,
  deriveAgentTeamParticipantsPlan,
} from "../agent-team-participants";
import { applyMigration, MIGRATION_DEFINITIONS, planMigration } from "../registry";
import { SCHEMA_AREA_CLASSIFICATIONS } from "../schema-area-classifications";

const teamChats = [
  { _id: "chat-one", coordination_agents: [{ agent_id: "agent-reviewer" }, { agent_id: "agent-tester" }] },
  { _id: "chat-two", coordination_agents: [{ agent_id: "agent-reviewer" }] },
];

describe("agent team participants backfill", () => {
  const conversations = { find: jest.fn() };
  const schemaMigrations = { updateOne: jest.fn() };
  const schemaVersions = { updateOne: jest.fn() };

  beforeEach(() => {
    jest.clearAllMocks();
    conversations.find.mockReturnValue({ toArray: async () => teamChats });
    schemaMigrations.updateOne.mockResolvedValue({});
    schemaVersions.updateOne.mockResolvedValue({});
    mockWriteTuples.mockResolvedValue({ enabled: true, writes: 2, deletes: 0 });
    mockGetCollection.mockImplementation((name: string) => {
      if (name === "conversations") return conversations;
      if (name === "schema_migrations") return schemaMigrations;
      if (name === "data_schema_versions") return schemaVersions;
      throw new Error(`Unexpected collection: ${name}`);
    });
  });

  it("is registered as an optional 0.6.0 migration in a classified area", () => {
    expect(MIGRATION_DEFINITIONS.find(d => d.id === AGENT_TEAM_PARTICIPANTS_MIGRATION_ID)).toMatchObject({
      release: "0.6.0", schema_area: "conversation_participants", kind: "explicit", required: false, implemented: true,
    });
    expect(SCHEMA_AREA_CLASSIFICATIONS.conversation_participants).toMatchObject({ classification: "migration" });
  });

  it("plans one participant tuple per joined teammate of live chats", async () => {
    const plan = await planMigration(AGENT_TEAM_PARTICIPANTS_MIGRATION_ID);
    expect(conversations.find).toHaveBeenCalledWith(
      { deleted_at: null, "coordination_agents.0": { $exists: true } },
      { projection: { _id: 1, coordination_agents: 1 } },
    );
    expect(plan.counts).toEqual({ team_conversations: 2, tuple_writes_planned: 3 });
    expect((plan as { tuples?: unknown }).tuples).toEqual([
      { user: "agent:agent-reviewer", relation: "participant", object: "conversation:chat-one" },
      { user: "agent:agent-tester", relation: "participant", object: "conversation:chat-one" },
      { user: "agent:agent-reviewer", relation: "participant", object: "conversation:chat-two" },
    ]);
  });

  it("skips chats with ids outside the tuple grammar and says so", () => {
    const plan = deriveAgentTeamParticipantsPlan([
      { _id: "chat-one", coordination_agents: [{ agent_id: "agent:with#hash" }] },
      { _id: "chat-two", coordination_agents: [{ agent_id: "agent-ok" }, { agent_id: 7 }] },
    ]);
    expect(plan.tuples).toEqual([{ user: "agent:agent-ok", relation: "participant", object: "conversation:chat-two" }]);
    expect(plan.warnings).toHaveLength(1);
  });

  it("writes the tuples and records the schema version", async () => {
    const result = await applyMigration({
      migrationId: AGENT_TEAM_PARTICIPANTS_MIGRATION_ID,
      actor: "admin@example.test",
      confirmation: AGENT_TEAM_PARTICIPANTS_CONFIRMATION,
      now: "2026-12-11T00:00:00.000Z",
    });
    expect(mockWriteTuples).toHaveBeenCalledWith({ writes: expect.arrayContaining([expect.objectContaining({ relation: "participant" })]), deletes: [] });
    expect(result.applied_counts).toEqual({ tuple_writes_applied: 2 });
    expect(schemaVersions.updateOne).toHaveBeenCalledWith(
      { _id: "conversation_participants" },
      expect.objectContaining({ $set: expect.objectContaining({ version: 2 }) }),
      { upsert: true },
    );
  });

  it("does not record completion when OpenFGA is not configured", async () => {
    mockWriteTuples.mockResolvedValue({ enabled: false, writes: 0, deletes: 0 });
    await expect(applyMigration({
      migrationId: AGENT_TEAM_PARTICIPANTS_MIGRATION_ID,
      actor: "admin@example.test",
      confirmation: AGENT_TEAM_PARTICIPANTS_CONFIRMATION,
      now: "2026-12-11T00:00:00.000Z",
    })).rejects.toThrow(/not configured/);
    expect(schemaVersions.updateOne).not.toHaveBeenCalled();
  });
});
