import { ADMIN_DESTINATIONS } from "@/components/admin/workspace/admin-routes";
import { CREDENTIALS_GROUPS } from "@/components/credentials/navigation";
import { PERSONAL_SETTINGS_ROUTES } from "@/components/settings/settings-routes";
import { redactSecrets } from "@/lib/crawl-stream";
import { PLATFORM_RESOURCE_ID_PATTERN } from "@/lib/platform-resource-id";

const STATIC_PAGES = new Map<string, string>([
  ["/", "Home"],
  ["/admin", "Admin"],
  ["/agent-builder", "Agent Builder"],
  ["/agent-builder/history", "Agent Builder history"],
  ["/autonomous", "Autonomous"],
  ["/chat", "Chat"],
  ["/credentials", "Credentials"],
  ["/dynamic-agents", "Agents"],
  ["/insights", "Insights"],
  ["/knowledge-bases", "Knowledge Bases"],
  ["/knowledge-bases/collections", "Knowledge Bases / Collections"],
  ["/knowledge-bases/graph", "Knowledge Bases / Graph"],
  ["/knowledge-bases/ingest", "Knowledge Bases / Data Sources"],
  ["/knowledge-bases/ingestion-sources", "Knowledge Bases / Data Sources"],
  ["/knowledge-bases/mcp-tools", "Knowledge Bases / MCP Tools"],
  ["/knowledge-bases/search", "Knowledge Bases / Search"],
  ["/platform/connect", "Connect a client"],
  ["/projects", "Projects"],
  ["/schedules", "Schedules"],
  ["/settings", "Settings"],
  ["/skills", "Skills"],
  ["/skills/editor", "Skill Editor"],
  ["/skills/gateway", "Skills Gateway"],
  ["/skills/scan-history", "Skill Scan History"],
  ["/workflows", "Workflows"],
]);

for (const { href, label } of ADMIN_DESTINATIONS) STATIC_PAGES.set(href, `Admin / ${label}`);
for (const { href, label } of PERSONAL_SETTINGS_ROUTES) STATIC_PAGES.set(href, `Settings / ${label}`);
for (const group of CREDENTIALS_GROUPS) {
  for (const { href, label } of group.items) {
    if (href) STATIC_PAGES.set(href, `Credentials / ${label}`);
  }
}

const DYNAMIC_PAGES = [
  { id: "/chat/webhooks/[taskId]", name: "Autonomous chat", match: /^\/chat\/webhooks\/[^/]+$/ },
  { id: "/chat/[uuid]", name: "Chat conversation", match: /^\/chat\/[^/]+$/ },
  { id: "/skills/workspace/[id]", name: "Skill Workspace", match: /^\/skills\/workspace\/([^/]+)$/ },
  { id: "/workflows/run/[id]", name: "Workflow run", match: /^\/workflows\/run\/[^/]+$/ },
] as const;

const PAGE_LABELS = new Map(STATIC_PAGES);
for (const { id, name } of DYNAMIC_PAGES) PAGE_LABELS.set(id, name);

export function helperPageLabel(pageId: unknown): string | undefined {
  return typeof pageId === "string" ? PAGE_LABELS.get(pageId) : undefined;
}

function resourceFocus(kind: "agent" | "workflow" | "skill", resourceId: string | null) {
  if (resourceId && PLATFORM_RESOURCE_ID_PATTERN.test(resourceId) && redactSecrets(resourceId) === resourceId) {
    return { kind, resource_id: resourceId };
  }
}

function focusedResource(pathname: string, search: string) {
  if (pathname === "/dynamic-agents") {
    return resourceFocus("agent", new URLSearchParams(search).get("agent"));
  }
  if (pathname === "/workflows") {
    return resourceFocus("workflow", new URLSearchParams(search).get("workflow"));
  }
  const skill = /^\/skills\/workspace\/([^/]+)$/.exec(pathname);
  if (skill) {
    try {
      return resourceFocus("skill", decodeURIComponent(skill[1]));
    } catch {
      return undefined;
    }
  }
}

export function helperPageContext(pathname: string, search: string) {
  const pageId = STATIC_PAGES.has(pathname) ? pathname : DYNAMIC_PAGES.find(({ match }) => match.test(pathname))?.id;
  const focus = focusedResource(pathname, search);
  return {
    ...(pageId && { page_id: pageId }),
    ...(focus && { focused_resource: focus }),
  };
}
