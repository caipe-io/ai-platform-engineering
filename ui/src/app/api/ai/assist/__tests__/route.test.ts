/** @jest-environment node */

import { NextRequest } from "next/server";
import { getCollection } from "@/lib/mongodb";
import { fetchAssistantSuggest } from "@/lib/server/assistant-suggest-da";
import { POST } from "../route";

const mockFindSettings = jest.fn();
const mockFindRegistered = jest.fn();

jest.mock("@/lib/da-proxy", () => ({
  authenticateRequest: jest.fn(async () => ({})),
}));
jest.mock("@/lib/server/ai-assist-rate-limit", () => ({
  consume: jest.fn(() => ({ allowed: true, limit: 10, remaining: 9, windowMs: 60_000 })),
}));
jest.mock("@/lib/mongodb", () => ({
  getCollection: jest.fn(async (name: string) => {
    if (name === "platform_config") return { findOne: mockFindSettings };
    if (name === "llm_models") return { findOne: mockFindRegistered };
    throw new Error("Unexpected collection");
  }),
}));
jest.mock("@/lib/server/assistant-suggest-da");

const configuredModel = { id: "configured-model", provider: "configured-provider" };
const registeredModel = { id: "registered-model", provider: "registered-provider" };

function conversationTitleRequest(message = "Plan the example release checks") {
  return new NextRequest("https://example.test/api/ai/assist", {
    method: "POST",
    body: JSON.stringify({
      task: "conversation-title",
      context: { current_value: message },
    }),
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockFindRegistered.mockResolvedValue({ model_id: registeredModel.id, provider: registeredModel.provider });
  jest.mocked(fetchAssistantSuggest).mockResolvedValue({ ok: true, content: "Plan release checks" });
});

it.each(["unset", "unavailable"])("keeps the provisional title when Platform LLM settings are %s", async (settingsState) => {
  if (settingsState === "unset") mockFindSettings.mockResolvedValueOnce({});
  else mockFindSettings.mockRejectedValueOnce(new Error("Settings database unavailable"));

  const response = await POST(conversationTitleRequest());

  expect(response.status).toBe(200);
  expect(await response.text()).toBe('data: {"type":"done"}\n\n');
  expect(mockFindSettings).toHaveBeenCalledTimes(1);
  expect(getCollection).not.toHaveBeenCalledWith("llm_models");
  expect(fetchAssistantSuggest).not.toHaveBeenCalled();
});

it("uses the selected Platform LLM for the conversation title", async () => {
  mockFindSettings.mockResolvedValueOnce({ platform_llm: configuredModel });

  const response = await POST(conversationTitleRequest());

  expect(await response.text()).toContain('data: {"type":"content","text":"Plan release checks"}');
  expect(getCollection).not.toHaveBeenCalledWith("llm_models");
  expect(fetchAssistantSuggest).toHaveBeenCalledWith({}, expect.objectContaining({
    model: configuredModel,
    user_message: '{"first_message":"Plan the example release checks"}',
  }), expect.any(Number));
});

it("masks a serialized auth token before sending it to the selected title model", async () => {
  mockFindSettings.mockResolvedValueOnce({ platform_llm: configuredModel });
  const message = JSON.stringify({ auth_token: "synthetic-marker", note: "check schedule" });
  const response = await POST(conversationTitleRequest(message));
  await response.text();
  expect(fetchAssistantSuggest).toHaveBeenCalledWith({}, expect.objectContaining({
    model: configuredModel,
    user_message: JSON.stringify({ first_message: '{"auth_token":"[redacted]","note":"check schedule"}' }),
  }), expect.any(Number));
});
