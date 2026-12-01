/**
 * @jest-environment jsdom
 */

import { render,waitFor } from "@testing-library/react";

const mockDeliverAgentCompletionAlert = jest.fn(async () => ({
  chimePlayed: false,
  notificationShown: true,
}));
const mockDeliverAgentInputBrowserAlert = jest.fn(async () => true);
const mockFetch = jest.fn(async () => ({ ok: true, json: async () => ({ data: { browser_alert: true } }) }));
const mockLoadPreferences = jest.fn(async () => ({
  browserEnabled: true,
  chimeEnabled: false,
}));

let mockChatState: {
  conversations: Array<Record<string,unknown>>;
  streamingConversations: Map<string,Record<string,unknown>>;
};

jest.mock("@/lib/agent-completion-notifications",() => ({
  deliverAgentCompletionAlert: (...args: unknown[]) => mockDeliverAgentCompletionAlert(...args),
  deliverAgentInputBrowserAlert: (...args: unknown[]) => mockDeliverAgentInputBrowserAlert(...args),
  loadAgentCompletionPreferences: () => mockLoadPreferences(),
  prepareBrowserNotificationDelivery: jest.fn(async () => true),
  primeCompletionChime: jest.fn(async () => true),
}));

jest.mock("@/store/chat-store",() => ({
  useChatStore: (selector: (state: typeof mockChatState) => unknown) => selector(mockChatState),
}));

import { AgentCompletionNotifier } from "../AgentCompletionNotifier";

function conversation(turnStatus: "done" | "interrupted" | "waiting_for_input") {
  return {
    id: "conversation-primary",
    title: "Example conversation",
    messages: [{
      id: "message-primary",
      role: "assistant",
      content: "Finished",
      isFinal: turnStatus === "done",
      turnStatus,
      agentName: "Example agent",
    }],
  };
}

describe("AgentCompletionNotifier",() => {
  const fetchBeforeTests = global.fetch;
  afterAll(() => {
    global.fetch = fetchBeforeTests;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = mockFetch as unknown as typeof fetch;
    mockChatState = {
      conversations: [conversation("done")],
      streamingConversations: new Map([["conversation-primary",{}]]),
    };
  });

  it("emits one alert when a successful stream leaves the shared streaming map",async () => {
    const view = render(<AgentCompletionNotifier />);

    mockChatState = {
      conversations: [conversation("done")],
      streamingConversations: new Map(),
    };
    view.rerender(<AgentCompletionNotifier />);

    await waitFor(() => {
      expect(mockDeliverAgentCompletionAlert).toHaveBeenCalledWith({
        agentName: "Example agent",
        conversationId: "conversation-primary",
        messageId: "message-primary",
      });
    });
    expect(mockDeliverAgentCompletionAlert).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledWith("/api/notifications/agent-events", expect.objectContaining({
      body: JSON.stringify({
        conversation_id: "conversation-primary",
        event_id: "web:message-primary:completed",
        event_type: "completed",
      }),
    }));
  });

  it.each(["interrupted","waiting_for_input"] as const)(
    "does not send a completion alert for a %s turn",
    async (turnStatus) => {
      const view = render(<AgentCompletionNotifier />);

      mockChatState = {
        conversations: [conversation(turnStatus)],
        streamingConversations: new Map(),
      };
      view.rerender(<AgentCompletionNotifier />);

      await Promise.resolve();
      expect(mockDeliverAgentCompletionAlert).not.toHaveBeenCalled();
      if (turnStatus === "waiting_for_input") {
        expect(mockFetch).toHaveBeenCalledWith("/api/notifications/agent-events", expect.objectContaining({
          body: expect.stringContaining('"event_type":"input_required"'),
        }));
        await waitFor(() => expect(mockDeliverAgentInputBrowserAlert).toHaveBeenCalledWith({
          conversationId: "conversation-primary",
          messageId: "message-primary",
        }));
      } else {
        expect(mockFetch).not.toHaveBeenCalled();
      }
    },
  );
});
