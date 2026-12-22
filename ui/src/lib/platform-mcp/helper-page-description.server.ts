import { NextRequest } from "next/server";

import { GET as getPlatformConfig } from "@/app/api/admin/platform-config/route";
import { findAdminDestinationById } from "@/components/admin/workspace/admin-routes";
import { filterVisibleCatalogAgents } from "@/lib/agent-catalog-visibility";
import { ApiError } from "@/lib/api-middleware";
import { getConfig } from "@/lib/config";
import { getCollection } from "@/lib/mongodb";
import { redactHelperText } from "@/lib/platform-helper-history.server";
import { helperPageLabel } from "@/lib/platform-helper-page-context";
import { normalizePlatformHelperRetentionDays } from "@/lib/platform-mcp/helper-settings.server";
import { bindPlatformMcpRequestIdentity, type PlatformMcpRequestIdentity } from "@/lib/platform-mcp/request-identity.server";
import { hasOrganizationAdmin } from "@/lib/rbac/platform-admin";
import type { DynamicAgentConfig } from "@/types/dynamic-agent";

const ADMIN_DEFAULTS_PAGE = findAdminDestinationById("defaults")?.href;
const SAFE_DISPLAY_LENGTH = 100;

function safeLabel(value: unknown, bearer: string): string | undefined {
  if (typeof value !== "string" || /^\s*$/.test(value) || value.length > SAFE_DISPLAY_LENGTH ||
      /[\p{Cc}\p{Cf}<>]|:\/\//u.test(value) || redactHelperText(value, bearer) !== value) return;
  return value.trim();
}

interface DefaultsValues {
  default_agent_id?: string | null;
  schedule_editor_agent_id?: string | null;
  platform_llm?: { id: unknown; provider: unknown } | null;
  platform_helper_available?: boolean;
  platform_helper_enabled?: boolean;
  platform_helper_retention_days?: number;
}

export async function describeHelperPage(
  pageId: string,
  origin: string,
  auth: PlatformMcpRequestIdentity,
  bearer: string,
) {
  const page = helperPageLabel(pageId);
  if (!page) throw new ApiError("The current page could not be identified.", 404);
  if (pageId !== ADMIN_DEFAULTS_PAGE) return { page, details_available: false };
  if (!(await hasOrganizationAdmin(auth.session))) {
    throw new ApiError("Your account cannot read the Admin Defaults page.", 403);
  }

  const request = new NextRequest(new URL("/api/admin/platform-config?refresh=true", origin));
  bindPlatformMcpRequestIdentity(request, auth);
  const result = await getPlatformConfig(request, undefined);
  if (!result.ok) {
    if (result.status === 401 || result.status === 403) {
      throw new ApiError("Your account cannot read the Admin Defaults page.", 403);
    }
    throw new ApiError("Admin Defaults is temporarily unavailable.", 503);
  }
  const { data } = await result.json() as { data?: DefaultsValues };
  if (!data) throw new ApiError("Admin Defaults is temporarily unavailable.", 503);

  const ids = [...new Set([data.default_agent_id, data.schedule_editor_agent_id].filter((id): id is string =>
    typeof id === "string" && id.length > 0))];
  const selected = ids.length ? await (await getCollection<DynamicAgentConfig>("dynamic_agents"))
    .find({ _id: { $in: ids }, enabled: true })
    .project<DynamicAgentConfig>({ _id: 1, name: 1, visibility: 1, owner_id: 1, owner_subject: 1, owner_team_slug: 1, shared_with_teams: 1 })
    .toArray() : [];
  const visible = selected.length ? await filterVisibleCatalogAgents(auth.session, selected, {
    availableOnly: true, defaultAgentId: data.default_agent_id ?? null,
  }) : [];
  const agentLabel = (id: string) => safeLabel(visible.find(agent => String(agent._id) === id)?.name, bearer) ?? "Selected agent unavailable";
  const modelId = safeLabel(data.platform_llm?.id, bearer);
  const provider = safeLabel(data.platform_llm?.provider, bearer);
  const appName = safeLabel(getConfig("appName"), bearer);
  const fields = [
    {
      label: appName ? `Show the ${appName} helper` : "Show the helper",
      current: data.platform_helper_available ? (data.platform_helper_enabled ? "On" : "Off") : "Unavailable in this deployment",
      allowed: "On or Off when Platform MCP is enabled.",
    },
    {
      label: "Helper chat expiry (days)",
      current: String(normalizePlatformHelperRetentionDays(data.platform_helper_retention_days)),
      allowed: "A positive whole number of days.",
      note: "Move Helper chats to Trash after this many days of inactivity.",
    },
    {
      label: "Agent for new chats",
      current: data.default_agent_id ? agentLabel(data.default_agent_id) : "No default agent",
      allowed: "An enabled agent you can use, or No default agent.",
      note: "Selecting a platform default makes it available to everyone signed in. This fallback applies when a person has no personal default agent.",
    },
    {
      label: "Agent for schedule editing",
      current: data.schedule_editor_agent_id ? agentLabel(data.schedule_editor_agent_id) : "Use deployment/default chat agent",
      allowed: "An enabled agent you can use, or Use deployment/default chat agent.",
      note: "This setting does not grant users access to the selected agent.",
    },
    {
      label: "Model (Platform LLM)",
      current: data.platform_llm ? (modelId && provider ? `${modelId} (${provider})` : "Selected model unavailable") : "No platform LLM",
      allowed: "A model available in the model registry, or No platform LLM.",
      note: "Features with their own model keep using it.",
    },
    {
      label: "Agentic App (Assistant connection guidance)",
      allowed: "Choose an app with editable connection guidance.",
      note: "For a chosen app, the page can edit guide visibility, channel ID, button label and logo, popup title, Markdown instructions, and an optional action label and URL.",
    },
  ];
  return { page, details_available: true, fields };
}
