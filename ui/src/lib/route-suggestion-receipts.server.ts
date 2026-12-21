import type { SuggestionRecord } from "@/lib/feedback-suggestions.server";
import { getCollection } from "@/lib/mongodb";

export type RouteSuggestionReceipt = string | { id: string; instruction: string };

function receiptId(receipt: RouteSuggestionReceipt): string {
  return typeof receipt === "string" ? receipt : receipt.id;
}

export function routeSuggestionReceipt(receipts: RouteSuggestionReceipt[] | undefined, id: string) {
  const receipt = receipts?.find((entry) => receiptId(entry) === id);
  // A legacy receipt proves the append occurred, but cannot verify its text.
  return typeof receipt === "string" ? { id, instruction: null } : receipt;
}

// Keep evidence of the route write while the suggestion still accepts a decision.
export async function pendingRouteSuggestionReceipts(receipts: RouteSuggestionReceipt[] = []): Promise<RouteSuggestionReceipt[]> {
  if (!receipts.length) return [];
  const suggestions = await getCollection<Pick<SuggestionRecord, "_id" | "status" | "expiresAt">>("agent_suggestions");
  const pending = await suggestions.find(
    { _id: { $in: receipts.map(receiptId) }, status: "pending", expiresAt: { $gt: new Date() } },
    { projection: { _id: 1 }, readPreference: "primary" },
  ).toArray();
  const pendingIds = new Set(pending.map((suggestion) => suggestion._id));
  return receipts.filter((receipt) => pendingIds.has(receiptId(receipt)));
}
