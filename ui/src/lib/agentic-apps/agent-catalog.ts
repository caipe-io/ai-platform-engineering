import { ApiError } from "@/lib/api-middleware";
import type { DynamicAgentConfig } from "@/types/dynamic-agent";
import { resolveAgenticAppIcon } from "../../../app-sdk/agentic-app-manifest.mjs";
import { agenticAppUserContextFromSession, canAccessAgenticApp, canLaunchAgenticApp } from "./access";
import { loadConfiguredAgenticApps } from "./config";
import { buildAgenticAppRuntimePath } from "./runtime";
import { supportsAssistantClient } from "./assistant-clients";

/** Apply only after the caller's agent CAS check; app metadata never grants agent access. */
export function projectAgentAppIdentity<T extends DynamicAgentConfig>(
  agents: T[],
  session: Record<string, unknown>,
  { availableOnly = false }: { availableOnly?: boolean } = {},
): T[] {
  let apps;
  try {
    apps = loadConfiguredAgenticApps();
  } catch (error) {
    console.error("[AgentCatalog] Application configuration is unavailable", error instanceof Error ? error.message : String(error));
    throw new ApiError("Application configuration unavailable", 503);
  }
  const byAgent = new Map<string, (typeof apps)[number] | null>();
  for (const app of apps) {
    const id = app.manifest.ui.assistant?.agentId;
    if (!id) continue;
    if (byAgent.has(id)) {
      const previous = byAgent.get(id);
      if (previous?.manifest.ui.assistant?.streamPath || app.manifest.ui.assistant?.streamPath) {
        throw new ApiError("Ambiguous application agent ownership", 503);
      }
      // Shared platform agents retain their own identity and agent-level access;
      // each app still checks its own launch access before rendering its overlay.
      byAgent.set(id, null);
    } else {
      byAgent.set(id, app);
    }
  }
  const user = agenticAppUserContextFromSession(session);
  const client = session.authMethod === "bearer" &&
    session.authorizedParty === (process.env.KEYCLOAK_WEBEX_BOT_CLIENT_ID?.trim() || "caipe-webex-bot") ? "webex" : "webui";
  return agents.flatMap((agent) => {
    // Ignore any stale or user-supplied projection stored in an agent document.
    const clean = { ...agent };
    Reflect.deleteProperty(clean, "presentation");
    const app = byAgent.get(String(agent._id));
    if (!app) return [clean];
    if (!canAccessAgenticApp(app, user)) return [];
    const available = canLaunchAgenticApp(app, user) &&
      !(app.manifest.ui.assistant?.streamPath && session.isServiceAccount === true) &&
      (!app.manifest.ui.assistant?.streamPath || supportsAssistantClient(app.manifest.ui.assistant, client));
    if (availableOnly && !available) return [];
    const icon = resolveAgenticAppIcon(app.manifest.id, app.manifest.catalog?.icon);
    const stream = app.manifest.ui.assistant?.streamPath;
    const discover = available && stream && app.manifest.catalog?.capabilities?.includes("assistant-attachments-v1");
    return [{ ...clean, presentation: {
      ...(discover && { attachmentPolicyPath: buildAgenticAppRuntimePath(app.installation.appId, stream.slice(1).split("/")) }),
      app: { id: app.installation.appId, name: app.manifest.displayName, ...(icon ? { icon } : {}) },
      available,
    } }];
  });
}
