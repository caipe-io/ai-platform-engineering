/**
 * @jest-environment node
 */

/**
 * The multimodal `files` field must ride the request body of streamMessage for
 * both wire protocols — present when attachments exist, absent otherwise (so a
 * plain text turn is byte-identical to before). Mirrors the backend seam test
 * `test_sse_client.py::TestStreamChatPayload`.
 */

import { ASSISTANT_MESSAGE_ID_HEADER, ASSISTANT_TURN_ID_HEADER } from "@/lib/agentic-apps/request-headers";
import type { StreamCallbacks, StreamParams } from "../callbacks";
import { AGUIStreamAdapter } from "../clients/browser-agui-consumer";
import { CustomStreamAdapter } from "../clients/browser-custom-consumer";

const mockFetch = jest.fn();

/** A valid terminal frame for the selected protocol. */
function terminalSSEResponse(protocol: string): Response {
  return new Response(protocol === "agui" ? 'event: RUN_FINISHED\ndata: {"outcome":"success"}\n\n' : 'event: done\ndata: {}\n\n', { status: 200 });
}

function noopCallbacks(): StreamCallbacks {
  return {};
}

const FILES = [{ mime_type: "image/png", data: "Zm9v", name: "a.png" }];

beforeAll(() => {
  global.fetch = mockFetch;
  jest.spyOn(console, "error").mockImplementation(() => {});
});

beforeEach(() => {
  jest.clearAllMocks();
});

afterAll(() => {
  jest.restoreAllMocks();
});

function sentBody(): Record<string, unknown> {
  const [, init] = mockFetch.mock.calls[0];
  return JSON.parse(init.body as string);
}

describe.each([
  ["AG-UI", () => new AGUIStreamAdapter(), "agui"],
  ["custom", () => new CustomStreamAdapter(), "custom"],
])("%s adapter streamMessage files payload", (_label, makeAdapter, protocol) => {
  beforeEach(() => mockFetch.mockResolvedValue(terminalSSEResponse(protocol)));
  const base: StreamParams = {
    message: "hi",
    conversationId: "conv-1",
    agentId: "agent-1",
  };

  it("includes files in the body when present", async () => {
    await makeAdapter().streamMessage({ ...base, files: FILES }, noopCallbacks());

    const body = sentBody();
    expect(body.files).toEqual(FILES);
    // Base fields still intact.
    expect(body.message).toBe("hi");
    expect(body.conversation_id).toBe("conv-1");
    expect(body.protocol).toBe(protocol);
  });

  it("omits files when the array is empty", async () => {
    await makeAdapter().streamMessage({ ...base, files: [] }, noopCallbacks());
    expect(sentBody()).not.toHaveProperty("files");
  });

  it("omits files when unset", async () => {
    await makeAdapter().streamMessage(base, noopCallbacks());
    expect(sentBody()).not.toHaveProperty("files");
  });

  it.each(["streamMessage", "resumeStream"] as const)("forwards the UI turn ID for %s", async operation => {
    await makeAdapter()[operation](
      { ...base, turnId: "turn-1", resumeData: '{"type":"form_input","dismissed":true}' },
      noopCallbacks(),
    );
    expect(sentBody().turn_id).toBe("turn-1");
  });
});

it.each(["streamMessage", "resumeStream"] as const)("sends the host reply IDs in AG-UI %s headers", async (operation) => {
  mockFetch.mockResolvedValue(terminalSSEResponse("agui"));
  await new AGUIStreamAdapter()[operation]({
    conversationId: "example-conversation", agentId: "example-agent",
    message: "Example question", resumeData: "{}", turnId: "example-turn", assistantMessageId: "example-reply",
  }, noopCallbacks());
  const headers = new Headers(mockFetch.mock.calls[0][1].headers);
  expect(headers.get(ASSISTANT_MESSAGE_ID_HEADER)).toBe("example-reply");
  expect(headers.get(ASSISTANT_TURN_ID_HEADER)).toBe("example-turn");
  expect(sentBody()).not.toHaveProperty("assistant_message_id");
});
