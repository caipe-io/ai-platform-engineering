import { isPlatformChangeId } from "@/lib/platform-mcp/change-id";
import { createStreamEvent, isToolStartData, type StreamEvent } from "@/lib/streaming/types";

export const PLATFORM_CHANGE_REVIEW_TOOL = "platform_change_review";

function reviewMarkerId(event: StreamEvent): string | undefined {
  return event.type === "input_required" && !event.namespace?.length &&
      (event.metadata?.type === "platform_change_review" || event.metadata?.type === "platform_change_resumed") &&
      isPlatformChangeId(event.metadata.change_id)
    ? event.metadata.change_id : undefined;
}

export function platformReviewTimeline(events: StreamEvent[]) {
  const phases: { key: string; events: StreamEvent[]; reviewId?: string }[] = [];
  const placed = new Set<string>();
  let start = 0;
  let key = "initial";
  for (let index = 0; index < events.length; index += 1) {
    const reviewId = reviewMarkerId(events[index]);
    if (!reviewId || placed.has(reviewId)) continue;
    phases.push({ key, events: events.slice(start, index), reviewId });
    placed.add(reviewId);
    key = reviewId;
    start = index + 1;
  }
  phases.push({ key, events: start ? events.slice(start) : events });
  return { phases, standaloneReviewIds: platformChangeIdsFromEvents(events).filter(id => !placed.has(id)) };
}

export function platformChangeReviewEvent(interruptId: unknown, args: Record<string, unknown> | undefined): StreamEvent | undefined {
  if (typeof interruptId !== "string" || !interruptId || !isPlatformChangeId(args?.change_id)) return;
  return {
    ...createStreamEvent("input_required", { namespace: [] }),
    metadata: { type: "platform_change_review", interrupt_id: interruptId, change_id: args.change_id },
  };
}

export function pendingPlatformReviewId(events: StreamEvent[] | undefined): string | undefined {
  const pause = events?.findLast(event => event.type === "input_required" && !event.namespace?.length);
  return pause?.metadata?.type === "platform_change_review" && isPlatformChangeId(pause.metadata.change_id)
    ? pause.metadata.change_id : undefined;
}

export function platformChangeIdsFromEvents(events: StreamEvent[]): string[] {
  const proposals = new Set<string>();
  const calls = new Set<string>();
  for (const event of events) {
    const reviewId = reviewMarkerId(event);
    if (reviewId) proposals.add(reviewId);
    const { type, toolData, namespace } = event;
    if (!toolData || namespace?.length || !toolData.tool_call_id) continue;
    if (type === "tool_start" && isToolStartData(toolData)) {
      if (toolData.tool_name === "propose_platform_change" || toolData.tool_name === "propose_agent_prompt_edit") {
        calls.add(toolData.tool_call_id);
      } else {
        calls.delete(toolData.tool_call_id);
      }
    }
    if (type !== "tool_end" || !calls.delete(toolData.tool_call_id) ||
        !("result" in toolData) || !toolData.result || toolData.error) continue;
    try {
      const result = JSON.parse(toolData.result);
      if (isPlatformChangeId(result?.change_id)) proposals.add(result.change_id);
    } catch {
      // The first-party controls require a structured proposal result.
    }
  }
  return [...proposals];
}
