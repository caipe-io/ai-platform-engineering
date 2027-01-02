import type { StreamEvent } from "@/lib/streaming/types";
import type { ChatMessage } from "@/types/a2a";

export function chatTurnStreamEvents(
  streamEvents: StreamEvent[],
  messages: ChatMessage[],
  messageIndex: number,
  streaming: boolean,
): StreamEvent[] {
  const message = messages[messageIndex];
  if (message?.role !== "assistant") return [];
  if (streaming) return streamEvents;
  if (message.streamEvents?.length) return message.streamEvents;

  // Legacy messages without their own events use the interval before the next prompt.
  const startTime = new Date(message.timestamp).getTime();
  let endTime = Infinity;
  for (let index = messageIndex + 1; index < messages.length; index += 1) {
    if (messages[index].role === "user") {
      endTime = new Date(messages[index].timestamp).getTime();
      break;
    }
  }
  return streamEvents.filter(event => {
    if (!event.timestamp) {
      return messageIndex === messages.length - 1 ||
        (messageIndex === messages.length - 2 && messages[messages.length - 1].role === "assistant");
    }
    const eventTime = new Date(event.timestamp).getTime();
    return eventTime >= startTime && eventTime < endTime;
  });
}
