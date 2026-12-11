/** @jest-environment node */
import { admitTeammates } from "../team-admission.server";

// Placeholder Ed25519 did:key values: valid format, not real identities.
const exampleDid = (digit: string) => `did:key:z6Mk${digit.repeat(44)}`;

const mockUse = jest.fn();
const mockParticipants = jest.fn();
const mockCid = jest.fn();
const mockAuditWrite = jest.fn();
jest.mock("@/lib/rbac/openfga-agent-authz", () => ({ requireAgentUsePermission: (...args: unknown[]) => mockUse(...args) }));
jest.mock("@/lib/rbac/conversation-participants", () => ({ checkConversationParticipants: (...args: unknown[]) => mockParticipants(...args) }));
jest.mock("@/lib/chat-agent-directory.server", () => ({ approvedDirectoryCid: (...args: unknown[]) => mockCid(...args) }));
jest.mock("@/lib/audit", () => ({ getAuditBackend: () => ({ write: mockAuditWrite }) }));

const review = "a2a-remote-review";
const risk = "a2a-remote-risk";
const didReview = exampleDid("1");
const didRisk = exampleDid("2");
const cid = "baeareiexampleexampleexample";
const roster = [{ agent_id: review, role: "reviewer" }, { agent_id: risk, role: "risk" }];
const identities = new Map([[review, { did: didReview, cid }], [risk, { did: didRisk, cid }]]);
const denied = () => new Response(null, { status: 403 });
const input = (overrides = {}) => ({
  auth: { subject: "example-owner", email: "owner@example.test" }, chatId: "example-chat", turn: "turn-1",
  roster, identities, approvedIds: new Set([review, risk]), ...overrides,
});

beforeEach(() => {
  jest.resetAllMocks();
  mockUse.mockResolvedValue(null);
  mockParticipants.mockResolvedValue([true, true]);
  mockCid.mockReturnValue(cid);
});

it("admits teammates that pass every check, with their bound DID", async () => {
  const result = await admitTeammates(input());
  expect(result.refused).toEqual([]);
  expect(result.admitted).toEqual([{ ...roster[0], did: didReview }, { ...roster[1], did: didRisk }]);
  expect(mockParticipants).toHaveBeenCalledWith("example-chat", [review, risk]);
  expect(mockUse).toHaveBeenCalledWith(expect.objectContaining({ subject: "example-owner", agentId: review }));
});

it.each([
  ["DENY_NOT_PERMITTED", () => mockUse.mockImplementation(async ({ agentId }) => agentId === risk ? denied() : null), {}],
  ["DENY_NOT_PARTICIPANT", () => mockParticipants.mockResolvedValue([true, false]), {}],
  ["DENY_NOT_APPROVED", () => undefined, { approvedIds: new Set([review]) }],
  ["DENY_NO_IDENTITY", () => undefined, { identities: new Map([[review, { did: didReview, cid }]]) }],
  ["DENY_RECORD_CHANGED", () => mockCid.mockImplementation((id: string) => id === risk ? "baeareinewrecordnewrecord" : cid), {}],
])("refuses only the failing teammate with %s", async (reason, arrange, overrides) => {
  arrange();
  const result = await admitTeammates(input(overrides));
  expect(result.admitted.map(peer => peer.agent_id)).toEqual([review]);
  expect(result.refused).toEqual([{ ...roster[1], reason }]);
});

it("refuses a teammate whose Directory approval was withdrawn", async () => {
  mockCid.mockReturnValue(null);
  const result = await admitTeammates(input());
  expect(result.admitted).toEqual([]);
  expect(result.refused.map(peer => peer.reason)).toEqual(["DENY_RECORD_CHANGED", "DENY_RECORD_CHANGED"]);
});

it.each([
  ["the participant check fails", () => mockParticipants.mockRejectedValue(new Error("OpenFGA unavailable"))],
  ["the use check is unavailable", () => mockUse.mockResolvedValue(new Response(null, { status: 503 }))],
])("fails the whole turn closed when %s", async (_case, arrange) => {
  arrange();
  const spy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  await expect(admitTeammates(input())).rejects.toMatchObject({ statusCode: 503, code: "DENY_PDP_UNAVAILABLE" });
  spy.mockRestore();
  expect(mockAuditWrite).toHaveBeenCalledTimes(2);
  expect(mockAuditWrite.mock.calls.every(([event]) => event.reason_code === "DENY_PDP_UNAVAILABLE" && event.outcome === "deny")).toBe(true);
});

it("checks every teammate in parallel", async () => {
  let pending = 0;
  let peak = 0;
  mockUse.mockImplementation(async () => {
    peak = Math.max(peak, ++pending);
    await new Promise(resolve => setTimeout(resolve, 5));
    pending--;
    return null;
  });
  await admitTeammates(input());
  expect(peak).toBe(2);
});

it("audits one decision per teammate without content or key material", async () => {
  mockParticipants.mockResolvedValue([true, false]);
  await admitTeammates(input());
  const events = mockAuditWrite.mock.calls.map(([event]) => event);
  expect(events).toEqual([
    expect.objectContaining({ type: "agent_team_admission", outcome: "allow", reason_code: "OK", resource_ref: `agent:${review}`,
      context_id: "example-chat", correlation_id: "turn-1", identity: didReview, source: "bff" }),
    expect.objectContaining({ outcome: "deny", reason_code: "DENY_NOT_PARTICIPANT", resource_ref: `agent:${risk}` }),
  ]);
  const serialized = JSON.stringify(events);
  expect(serialized).not.toContain("example-owner");
  expect(serialized).not.toContain("owner@example.test");
  expect(events[0].subject_hash).toMatch(/^sha256:[a-f0-9]{64}$/);
});

describe("revocation and rotation reach the next turn", () => {
  it.each([
    ["removal from the chat", () => mockParticipants.mockResolvedValue([true, false]), {}, "DENY_NOT_PARTICIPANT"],
    ["revoked use", () => mockUse.mockImplementation(async ({ agentId }) => agentId === risk ? denied() : null), {}, "DENY_NOT_PERMITTED"],
    ["a disabled or unapproved agent", () => undefined, { approvedIds: new Set([review]) }, "DENY_NOT_APPROVED"],
    ["an unbound identity after rotation", () => undefined, { identities: new Map([[review, { did: didReview, cid }]]) }, "DENY_NO_IDENTITY"],
  ])("refuses after %s", async (_case, arrange, overrides, reason) => {
    expect((await admitTeammates(input())).admitted).toHaveLength(2);
    arrange();
    const next = await admitTeammates(input(overrides));
    expect(next.refused).toEqual([{ ...roster[1], reason }]);
  });

  it("hands out the rotated DID, never the old one", async () => {
    const rotated = exampleDid("3");
    const next = await admitTeammates(input({ identities: new Map([[review, { did: didReview, cid }], [risk, { did: rotated, cid }]]) }));
    expect(next.admitted.find(peer => peer.agent_id === risk)?.did).toBe(rotated);
  });
});
