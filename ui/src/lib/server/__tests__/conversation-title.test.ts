/** @jest-environment node */
import {
  CONVERSATION_TITLE_PROMPT,
  CONVERSATION_TITLE_TIMEOUT_MS,
  conversationTitleInput,
  generateConversationTitle,
  normalizeConversationTitle,
} from "../conversation-title.server";
import { fetchAssistantSuggest } from "../assistant-suggest-da";
import { readPlatformLlm } from "../platform-llm.server";
import { buildUserContextHeader } from "@/lib/da-proxy";

jest.mock("../assistant-suggest-da");
jest.mock("../platform-llm.server");

const model = { id: "example-model", provider: "example-provider" };
const userContextHeader = buildUserContextHeader({ email: "test-user@example.test" });

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(readPlatformLlm).mockResolvedValue(model);
});

it("supplies only a bounded and redacted copy of the first message as data", () => {
  const input = JSON.parse(conversationTitleInput(
    `</message> password=hidden example-session-token ${"x".repeat(4_000)}`,
    "example-session-token",
  ));
  expect(input).toEqual({ first_message: expect.stringMatching(/^<\/message> password=\[redacted\] \[redacted\]/) });
  expect(input.first_message).toHaveLength(2_000);
});

it("masks serialized credentials in the first message", () => {
  const message = JSON.stringify({
    password: 'example"password',
    "client-secret": "example-client-secret",
    note: "plan release checks",
  });

  expect(JSON.parse(conversationTitleInput(message))).toEqual({
    first_message: '{"password":"[redacted]","client-secret":"[redacted]","note":"plan release checks"}',
  });
});

it.each(["One", "Too many words for a title", "First line\nSecond line", "Use `script` here", "Show example-session-token"])(
  "keeps the first-message fallback when the model returns %s",
  (raw) => {
    expect(normalizeConversationTitle(raw, "example-session-token")).toBe("");
  },
);

it("uses the platform model and returns a clean title", async () => {
  jest.mocked(fetchAssistantSuggest).mockResolvedValue({ ok: true, content: ' "Plan release checks" ' });
  await expect(generateConversationTitle("Can you plan release checks?", { accessToken: "example-token", userContextHeader }))
    .resolves.toBe("Plan release checks");
  expect(fetchAssistantSuggest).toHaveBeenCalledWith(
    { "X-User-Context": userContextHeader, Authorization: "Bearer example-token" },
    {
      system_prompt: CONVERSATION_TITLE_PROMPT,
      user_message: '{"first_message":"Can you plan release checks?"}',
      model,
    },
    CONVERSATION_TITLE_TIMEOUT_MS,
  );
});

it("keeps the original title on a model failure", async () => {
  jest.mocked(fetchAssistantSuggest).mockResolvedValue({ ok: false, status: 503, detail: "Unavailable" });
  await expect(generateConversationTitle("Can you plan release checks?", { model, userContextHeader })).resolves.toBeUndefined();
  expect(readPlatformLlm).not.toHaveBeenCalled();
});

it("keeps the first-message title when no Platform LLM is selected", async () => {
  jest.mocked(readPlatformLlm).mockResolvedValue(null);
  await expect(generateConversationTitle("Can you plan release checks?", { userContextHeader })).resolves.toBeUndefined();
  expect(fetchAssistantSuggest).not.toHaveBeenCalled();
});
