/**
 * One-shot handoff for the Home page hero composer: it creates a conversation
 * and navigates to it before a message can be sent (ChatPanel only exists once
 * a conversation id is in the URL), so the pending turn is stashed here and
 * picked up by ChatPanel on mount instead of duplicating the send pipeline.
 */

import type { InputFile } from "@/lib/file-attachments";

export interface PendingFirstMessage {
  text: string;
  files: InputFile[];
}

// Navigation can start a second chat while the first still awaits its policy.
// Keep the handoffs separate and release abandoned bytes after a bounded interval.
const pending = new Map<string, PendingFirstMessage & { timer: ReturnType<typeof setTimeout> }>();

export function setPendingFirstMessage(
  conversationId: string,
  text: string,
  files: InputFile[] = [],
): void {
  clearTimeout(pending.get(conversationId)?.timer);
  const timer = setTimeout(() => pending.delete(conversationId), 30 * 60_000);
  pending.set(conversationId, { text, files, timer });
}

/** Returns and clears the pending message if it matches this conversation. */
export function takePendingFirstMessage(
  conversationId: string,
  waitForFiles = false,
): PendingFirstMessage | null {
  const entry = pending.get(conversationId);
  if (!entry || (waitForFiles && entry.files.length)) return null;
  const { text, files, timer } = entry;
  clearTimeout(timer);
  pending.delete(conversationId);
  return { text, files };
}
