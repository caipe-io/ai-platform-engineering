/** @jest-environment node */
import { findChatDirectoryAgents, listChatDirectoryAgents } from "@/lib/chat-agent-directory.server";
import type { Conversation } from "@/types/mongodb";

const mockAvailableAgents = jest.fn();
const mockFind = jest.fn();
jest.mock("@/lib/chat-a2a.server", () => ({
  a2aRegistryId: (id: string) => id.startsWith("a2a-remote-") ? id.slice(4) : null,
  availableChatA2AAgents: (...args: unknown[]) => mockAvailableAgents(...args),
}));
jest.mock("@/lib/mongodb", () => ({
  getCollection: async () => ({ find: (...args: unknown[]) => mockFind(...args) }),
}));

const ids = ["example", "changed", "joined", "restricted"].map(name => `remote-${name}`);
const approvals = Object.fromEntries(ids.map(id => [id, `record${id.replace(/-/g, "")}1234567890`]));
const summarySkill = "natural_language_processing/natural_language_generation/summarization";
const endpoint = "https://agents.example.test/.well-known/agent-card.json";
const auth = { subject: "owner" };
const conversation = {
  _id: "chat-example",
  coordination_agents: [{ agent_id: "a2a-remote-joined", handle: "joined" }],
} as Conversation;
const originalUrl = process.env.AGNTCY_DIRECTORY_URL;
const originalApprovals = process.env.AGNTCY_DIRECTORY_APPROVALS;

beforeEach(() => {
  jest.resetAllMocks();
  process.env.AGNTCY_DIRECTORY_URL = "https://directory.example.test";
  process.env.AGNTCY_DIRECTORY_APPROVALS = JSON.stringify(approvals);
});

afterEach(() => {
  jest.restoreAllMocks();
  if (originalUrl === undefined) delete process.env.AGNTCY_DIRECTORY_URL;
  else process.env.AGNTCY_DIRECTORY_URL = originalUrl;
  if (originalApprovals === undefined) delete process.env.AGNTCY_DIRECTORY_APPROVALS;
  else process.env.AGNTCY_DIRECTORY_APPROVALS = originalApprovals;
});

it("returns only approved, usable, unjoined records whose locator matches the active registry entry", async () => {
  mockAvailableAgents.mockResolvedValue([
    { _id: "a2a-remote-example", name: "Summary helper" },
    { _id: "a2a-remote-changed", name: "Changed helper" },
    { _id: "a2a-remote-joined", name: "Joined helper" },
    { _id: "a2a-remote-unapproved", name: "Unapproved helper" },
  ]);
  mockFind.mockReturnValue({ toArray: async () => [
    { _id: "remote-example", endpoint },
    { _id: "remote-changed", endpoint: "https://changed.example.test/agent.json" },
  ] });
  const fetchRecord = jest.spyOn(global, "fetch").mockImplementation(async () => Response.json({
    skills: [{ name: summarySkill }],
    locators: [{ urls: [endpoint] }],
  }));
  const signal = new AbortController().signal;
  await expect(findChatDirectoryAgents(auth, conversation, "Summarization", signal)).resolves.toEqual([
    { id: "a2a-remote-example", name: "Summary helper", skill: summarySkill },
  ]);
  expect(mockAvailableAgents).toHaveBeenCalledWith(auth);
  expect(mockFind).toHaveBeenCalledWith(
    { _id: { $in: ["remote-example", "remote-changed"] }, enabled: { $ne: false } },
    { projection: { endpoint: 1 } },
  );
  expect(fetchRecord.mock.calls.map(([url, options]) => [String(url), options])).toEqual(
    ["remote-example", "remote-changed"].map(id => [
      `https://directory.example.test/v1/agents/${approvals[id]}/export?format=oasf`,
      { cache: "no-store", redirect: "error", signal: expect.any(AbortSignal) },
    ]),
  );
});

it("rejects an empty search before any registry lookup", async () => {
  await expect(findChatDirectoryAgents(auth, conversation, " _ ", new AbortController().signal)).rejects.toMatchObject({
    code: "INVALID_DIRECTORY_SKILL",
  });
  expect(mockAvailableAgents).not.toHaveBeenCalled();
  expect(mockFind).not.toHaveBeenCalled();
});

it("browses deduplicated skills from approved records the caller can use", async () => {
  mockAvailableAgents.mockResolvedValue([
    { _id: "a2a-remote-joined", name: "Joined helper" },
    { _id: "a2a-remote-unapproved", name: "Unapproved helper" },
  ]);
  mockFind.mockReturnValue({ toArray: async () => [{ _id: "remote-joined", endpoint }] });
  const fetchRecord = jest.spyOn(global, "fetch").mockResolvedValue(Response.json({
    skills: [{ name: summarySkill }, { name: summarySkill }, { name: "language/review" }],
    locators: [{ urls: [endpoint] }],
  }));
  await expect(listChatDirectoryAgents(auth, new AbortController().signal)).resolves.toEqual([
    { id: "a2a-remote-joined", name: "Joined helper", skills: [summarySkill, "language/review"] },
  ]);
  expect(mockFind).toHaveBeenCalledWith(
    { _id: { $in: ["remote-joined"] }, enabled: { $ne: false } },
    { projection: { endpoint: 1 } },
  );
  expect(fetchRecord).toHaveBeenCalledTimes(1);
});
