/**
 * Shared SSE stream parser.
 *
 * Extracted from DynamicAgentClient.parseSSEStream. Uses getReader() + TextDecoder
 * for Safari compatibility (Safari's ReadableByteStream doesn't support pipeThrough).
 *
 * Both custom-adapter and agui-adapter use this to parse the raw SSE byte stream
 * from the gateway proxy.
 */

// ═══════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════

/** A single parsed SSE frame: the event type and its data payload. */
export interface RawSSEEvent {
  event: string;
  data: string;
  id?: string;
}

// ═══════════════════════════════════════════════════════════════
// Parser
// ═══════════════════════════════════════════════════════════════

/** Parse a complete data-bearing frame. Comments and keep-alives return no event. */
export function parseSSEFrame(frame: string): RawSSEEvent | undefined {
  let event = "message";
  let id: string | undefined;
  const data: string[] = [];

  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith("event: ")) {
      event = line.slice(7).trim();
    } else if (line.startsWith("id:")) {
      id = line.slice(3).trim();
    } else if (line.startsWith("data:")) {
      data.push(line.startsWith("data: ") ? line.slice(6) : line.slice(5));
    }
  }

  if (data.length === 0) return undefined;
  return { event, data: data.join("\n"), ...(id !== undefined && { id }) };
}

/**
 * Parse an SSE stream from a fetch Response.
 *
 * Yields one RawSSEEvent per data-bearing frame (delimited by `\n\n`).
 * Handles multi-line `data:` fields per the SSE spec.
 * Uses getReader() for Safari compatibility.
 */
export async function* parseSSEStream(
  response: Response,
): AsyncGenerator<RawSSEEvent, void, undefined> {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("Response body is not readable");
  }

  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      // Split on double newlines (SSE event separator)
      const events = buffer.split("\n\n");
      // Keep the last incomplete chunk in the buffer
      buffer = events.pop() || "";

      for (const frame of events) {
        const event = parseSSEFrame(frame);
        if (event) yield event;
      }
    }
  } finally {
    reader.releaseLock();
  }
}
