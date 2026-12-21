/**
 * @jest-environment node
 */
jest.mock("@/lib/mongodb", () => ({
  getCollection: jest.fn(),
}));

jest.mock("@/lib/api-middleware", () => ({
  getUserTeamIds: jest.fn().mockResolvedValue([]),
}));

import type { AgentSkill } from "@/types/agent-skill";

const baseSkill = (over: Partial<AgentSkill>): AgentSkill =>
  ({
    id: "skill-x",
    name: "x",
    description: "",
    category: "general",
    tasks: [],
    owner_id: "alice@example.com",
    is_system: false,
    created_at: new Date(),
    updated_at: new Date(),
    ...over,
  }) as AgentSkill;

const reload = async () => {
  jest.resetModules();
  return await import("@/lib/agent-skill-visibility");
};

describe("userCanModifyAgentSkill — built-in lock integration", () => {
  const original = process.env.ALLOW_BUILTIN_SKILL_MUTATION;
  afterEach(() => {
    if (original === undefined) {
      delete process.env.ALLOW_BUILTIN_SKILL_MUTATION;
    } else {
      process.env.ALLOW_BUILTIN_SKILL_MUTATION = original;
    }
  });

  it("locks built-ins by default", async () => {
    delete process.env.ALLOW_BUILTIN_SKILL_MUTATION;
    const { userCanModifyAgentSkill } = await reload();
    const skill = baseSkill({ is_system: true, owner_id: "system" });
    expect(
      userCanModifyAgentSkill(skill),
    ).toBe(false);
  });

  it("unlocks built-ins for everyone when env flag is true", async () => {
    process.env.ALLOW_BUILTIN_SKILL_MUTATION = "true";
    const { userCanModifyAgentSkill } = await reload();
    const skill = baseSkill({ is_system: true, owner_id: "system" });
    expect(
      userCanModifyAgentSkill(skill),
    ).toBe(true);
  });

  it("leaves user skills editable when built-ins are locked", async () => {
    delete process.env.ALLOW_BUILTIN_SKILL_MUTATION;
    const { userCanModifyAgentSkill } = await reload();
    const skill = baseSkill({ is_system: false, owner_id: "alice@example.com" });
    expect(
      userCanModifyAgentSkill(skill),
    ).toBe(true);
  });
});
