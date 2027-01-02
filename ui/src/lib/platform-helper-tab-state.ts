const STORAGE_KEY = "caipe:platform-helper";
const CONVERSATION_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

type HelperTabState = {
  open: boolean;
  expanded: boolean;
  conversationId?: string;
};

export function readHelperTabState(subject: string): HelperTabState | undefined {
  try {
    const saved: unknown = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY) ?? "null");
    if (!saved || typeof saved !== "object" || !("subject" in saved) || saved.subject !== subject) return;

    const open = "open" in saved && saved.open === true;
    const expanded = open && "expanded" in saved && saved.expanded === true;
    const conversationId = "conversationId" in saved && typeof saved.conversationId === "string" &&
      CONVERSATION_ID.test(saved.conversationId) ? saved.conversationId : undefined;
    return { open, expanded, conversationId };
  } catch {
    // Helper remains available without tab storage.
  }
}

export function writeHelperTabState(subject: string, { open, expanded, conversationId }: HelperTabState): void {
  try {
    if (open || conversationId) {
      window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ subject, open, expanded, conversationId }));
    } else {
      window.sessionStorage.removeItem(STORAGE_KEY);
    }
  } catch {
    // Helper remains available without tab storage.
  }
}
