import type { NextRequest } from "next/server";

import { successResponse, withErrorHandler } from "@/lib/api-middleware";
import { normalizeLegacyDynamicAgentModel, readDynamicAgentConfig } from "@/lib/dynamic-agent-config.server";
import {
  getWritablePlatformResource,
  parsePlatformResourceId,
  parsePlatformResourceKind,
  platformBuiltinToolDefinitions,
  platformResourceRevision,
  platformResourceView,
  requirePlatformKnowledgeBases,
} from "@/lib/platform-changes.server";
import { platformJsonBody, platformRequestIdentity } from "@/lib/platform-http.server";
import { platformMcpRequestIdentity } from "@/lib/platform-mcp/request-identity.server";
import { inspectPlatformRagCollection } from "@/lib/platform-mcp/rag-collections.server";
import { inspectRagWebSource, safePlatformDatasourceIds } from "@/lib/platform-mcp/rag-web-sources.server";
import { agentBuiltinToolEnabled, agentHasKnowledgeBaseSearch, MUTABLE_PLATFORM_FIELDS } from "@/lib/platform-resource-state.server";
import { agentRowPermissionsOrDefault, resolveAgentListPermissions } from "@/lib/rbac/resource-authz";

export const POST = withErrorHandler(async (request: NextRequest) => {
  const { user, session } = await platformRequestIdentity(request);
  const body = await platformJsonBody(request);
  const kind = parsePlatformResourceKind(body.kind);
  const resourceId = parsePlatformResourceId(body.resource_id);
  if (kind === "agent") {
    const agent = await readDynamicAgentConfig(session, resourceId);
    const { rows } = await resolveAgentListPermissions(session, [resourceId]);
    const permissions = agentRowPermissionsOrDefault(rows, resourceId);
    const editable = agent.config_driven !== true && permissions.can_manage && permissions.can_write;
    const config = normalizeLegacyDynamicAgentModel(agent);
    const toolSettings = body.include_tool_settings === true
      ? (await platformBuiltinToolDefinitions(request)).map(tool => ({
        id: tool.id, name: tool.name, description: tool.description,
        enabled: agentBuiltinToolEnabled({ ...agent }, tool.id), enabled_by_default: tool.enabled_by_default,
      })) : undefined;
    if (platformMcpRequestIdentity(request)?.botReview?.shared) {
      return successResponse({
        kind, resource_id: resourceId, editable, shared: true, revision: platformResourceRevision(kind, { ...agent }),
        resource: platformResourceView(kind, { model: config.model, enabled: config.enabled }),
        ...(toolSettings && { builtin_tools: toolSettings }),
      });
    }
    const datasourceIds = config.datasource_ids;
    const safeDatasourceIds = Array.isArray(datasourceIds) ? await safePlatformDatasourceIds(datasourceIds) : null;
    const resource = platformResourceView(kind, {
      ...config,
      ...(safeDatasourceIds && datasourceIds && { datasource_ids: datasourceIds.filter((id) => safeDatasourceIds.has(id)) }),
    });
    return successResponse({
      kind,
      resource_id: resourceId,
      resource: {
        ...resource,
        knowledge_base_search_enabled: agentHasKnowledgeBaseSearch({ ...agent }),
      },
      revision: platformResourceRevision(kind, { ...agent }),
      ...(editable && { editable_fields: [...MUTABLE_PLATFORM_FIELDS.agent] }),
      ...(toolSettings && { builtin_tools: toolSettings }),
      configuration_source: agent.config_driven === true ? "deployment" : "caipe",
      editable,
      ...(editable ? {} : { access: "read_only" }),
      editor_path: `/dynamic-agents?tab=agents&agent=${encodeURIComponent(resourceId)}&step=instructions`,
    });
  }
  if (kind === "rag_collection") {
    requirePlatformKnowledgeBases();
    const collection = await inspectPlatformRagCollection(session, resourceId);
    return successResponse({
      ...collection, kind, resource_id: resourceId,
      editor_path: `/knowledge-bases/collections?collection=${encodeURIComponent(resourceId)}`,
    });
  }
  if (kind === "rag_web_source") {
    const webSource = await inspectRagWebSource(request, resourceId);
    return successResponse({
      kind, resource_id: resourceId, resource: webSource, editable: false,
      editor_path: "/knowledge-bases/ingest",
    });
  }
  const resource = await getWritablePlatformResource(kind, resourceId, user, session, request);
  return successResponse({
    kind,
    resource_id: resourceId,
    resource: platformResourceView(kind, resource),
    revision: platformResourceRevision(kind, resource),
  });
});
