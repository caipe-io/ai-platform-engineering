import type { SuggestionRecord } from "@/lib/feedback-suggestions.server";
import { getCollection } from "@/lib/mongodb";

// Keep evidence of the route write while the suggestion still accepts a decision.
export async function pendingRouteSuggestionReceipts(receiptIds: string[] = []): Promise<string[]> {
  if (!receiptIds.length) return [];
  const suggestions = await getCollection<Pick<SuggestionRecord, "_id" | "status" | "expiresAt">>("agent_suggestions");
  const pending = await suggestions.find(
    { _id: { $in: receiptIds }, status: "pending", expiresAt: { $gt: new Date() } },
    { projection: { _id: 1 }, readPreference: "primary" },
  ).toArray();
  return pending.map((suggestion) => suggestion._id);
}
