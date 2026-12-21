const CHAT_TRASH_RETENTION_DAYS = 7;

export function chatTrashPurgeCutoff(now = Date.now()) {
  return new Date(now - CHAT_TRASH_RETENTION_DAYS * 86_400_000);
}
