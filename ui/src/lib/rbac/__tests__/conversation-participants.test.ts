/**
 * @jest-environment node
 */
import { readFileSync } from "node:fs";
import path from "node:path";

const mockWriteOpenFgaTuples = jest.fn();
const mockBatchCheckOpenFgaTuples = jest.fn();

jest.mock("@/lib/rbac/openfga", () => ({
  writeOpenFgaTuples: (...args: unknown[]) => mockWriteOpenFgaTuples(...args),
  batchCheckOpenFgaTuples: (...args: unknown[]) => mockBatchCheckOpenFgaTuples(...args),
}));

import {
  checkConversationParticipants,
  conversationParticipantTuples,
  deleteConversationParticipant,
  writeConversationParticipant,
} from "@/lib/rbac/conversation-participants";

const REPO_ROOT = path.resolve(__dirname, "../../../../..");

describe("conversation participant model", () => {
  it("accepts only agents as conversation participants in the deployed model", () => {
    const model = JSON.parse(readFileSync(
      path.join(REPO_ROOT, "charts/ai-platform-engineering/charts/openfga/authorization-model.json"),
      "utf8",
    ));
    const conversation = model.type_definitions.find((type: { type: string }) => type.type === "conversation");
    expect(conversation.relations.participant).toEqual({ this: {} });
    expect(conversation.metadata.relations.participant.directly_related_user_types).toEqual([{ type: "agent" }]);
  });

  it("declares the same relation in the authored model", () => {
    const source = readFileSync(path.join(REPO_ROOT, "deploy/openfga/model.fga"), "utf8");
    const conversation = source.slice(source.indexOf("type conversation"), source.indexOf("type admin_surface"));
    expect(conversation).toContain("define participant: [agent]");
  });

  it("is not used by any computed conversation permission", () => {
    const model = JSON.parse(readFileSync(
      path.join(REPO_ROOT, "charts/ai-platform-engineering/charts/openfga/authorization-model.json"),
      "utf8",
    ));
    const conversation = model.type_definitions.find((type: { type: string }) => type.type === "conversation");
    const computed = Object.entries(conversation.relations).filter(([name]) => name.startsWith("can_"));
    expect(JSON.stringify(computed)).not.toContain("participant");
  });
});

describe("conversation participant tuples", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockWriteOpenFgaTuples.mockResolvedValue({ enabled: true, writes: 1, deletes: 0 });
  });

  it("writes agent participant conversation", async () => {
    await writeConversationParticipant("chat-1", "a2a-remote-example");
    expect(mockWriteOpenFgaTuples).toHaveBeenCalledWith({
      writes: [{ user: "agent:a2a-remote-example", relation: "participant", object: "conversation:chat-1" }],
      deletes: [],
    });
  });

  it("deletes the same tuple", async () => {
    await deleteConversationParticipant("chat-1", "a2a-remote-example");
    expect(mockWriteOpenFgaTuples).toHaveBeenCalledWith({
      writes: [],
      deletes: [{ user: "agent:a2a-remote-example", relation: "participant", object: "conversation:chat-1" }],
    });
  });

  it("rejects ids that could inject another tuple", () => {
    expect(() => conversationParticipantTuples("chat-1", ["agent:other#member"])).toThrow();
    expect(() => conversationParticipantTuples("chat 1", ["a2a-remote-example"])).toThrow();
  });

  it("checks participants in order and propagates authorization outages", async () => {
    mockBatchCheckOpenFgaTuples.mockResolvedValueOnce([true, false]);
    await expect(checkConversationParticipants("chat-1", ["a", "b"])).resolves.toEqual([true, false]);

    mockBatchCheckOpenFgaTuples.mockRejectedValueOnce(new Error("OpenFGA unavailable"));
    await expect(checkConversationParticipants("chat-1", ["a"])).rejects.toThrow("OpenFGA unavailable");
  });
});
