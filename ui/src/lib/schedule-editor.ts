import { resolveUsableChatAgentId } from "@/lib/chat-agent-selection";
import { getConfig } from "@/lib/config";

export async function resolveScheduleEditorAgentId(preferred?: string | null): Promise<string> {
  if (preferred?.trim()) return preferred.trim();
  try {
    const response = await fetch("/api/admin/platform-config", { cache: "no-store" });
    if (response.ok) {
      const body = await response.json();
      const configured = body.data?.schedule_editor_agent_id;
      if (typeof configured === "string" && configured.trim()) return configured.trim();
    }
  } catch (error) {
    console.warn("Could not load the configured editor agent; using the deployment default.", error);
  }
  return getConfig("scheduleEditorAgentId")?.trim() || await resolveUsableChatAgentId();
}
