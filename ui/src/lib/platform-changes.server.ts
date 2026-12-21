import { randomUUID } from "node:crypto";

import { NextRequest } from "next/server";

import { filterVisibleCatalogAgents, getAgentCatalogRelationships } from "@/lib/agent-catalog-visibility";
import { ApiError } from "@/lib/api-error";
import { DEV_AUTH_SUBJECT } from "@/lib/auth/dev-auth-provider";
import { opaqueSecretDigest, randomOpaqueSecret } from "@/lib/auth/opaque-secret";
import { BUILTIN_LOCKED_MESSAGE, canMutateBuiltinSkill } from "@/lib/builtin-skill-policy";
import { getConfig, getServerConfig } from "@/lib/config";
import { normalizeLegacyDynamicAgentModel, normalizeRagCollectionIds, readDynamicAgentConfig, requireSubagentSelection, validateAgentTextFields, validateRagCollectionSelection } from "@/lib/dynamic-agent-config.server";
import { getCollection, isMongoDBConfigured } from "@/lib/mongodb";
import { isPlatformChangeId } from "@/lib/platform-mcp/change-id";
import { authorizePlatformBotDecision, isBotAgentOwner, isPlatformBotCall, requireBotAgentOwner, type PlatformBotReviewScope, type PlatformBotSurface, type SlackReviewThread } from "@/lib/platform-mcp/bot-chat.server";
import { platformMcpOrigin } from "@/lib/platform-mcp/config";
import {
  applyPlatformRagCollectionMutation, getWritablePlatformRagCollection, listPlatformRagCollections,
  requirePlatformRagCollectionChangeAccess, validatePlatformRagCollectionChanges,
} from "@/lib/platform-mcp/rag-collections.server";
import {
  createRagWebSource, inspectRagWebSource, listRagWebSources, normalizeRagWebSourceChanges,
  requireRagWebSourceCreateAccess, safePlatformDatasourceIds, type RagWebSourceCreateResult,
} from "@/lib/platform-mcp/rag-web-sources.server";
import { bindPlatformMcpRequestIdentity, platformMcpRequestIdentity } from "@/lib/platform-mcp/request-identity.server";
import { formatBotChangeDiff, PRIVATE_REVIEW_MESSAGE } from "@/lib/platform-mcp/review";
import { PLATFORM_RESOURCE_ID_PATTERN } from "@/lib/platform-resource-id";
import {
  agentBuiltinToolEnabled,
  agentHasKnowledgeBaseSearch,
  assertPlatformSecretFree,
  MUTABLE_PLATFORM_FIELDS,
  PLATFORM_RESOURCE_KINDS,
  platformResourceRevision,
  platformResourceSnapshot,
  platformSafeView,
  redactPlatformText,
  setExpectedPlatformRevision,
  type PlatformResourceKind,
} from "@/lib/platform-resource-state.server";
import {
  filterResourcesByPermission,
  requireAgentPermission,
  requireResourcePermission,
  requireSkillPermission,
  subjectFromSession,
  type ResourceAuthzSession,
} from "@/lib/rbac/resource-authz";
import { requireWorkflowConfigWriteAccess } from "@/lib/rbac/workflow-config-rebac";
import { organizationObjectId } from "@/lib/rbac/organization";
import { checkOpenFgaTuple } from "@/lib/rbac/openfga";
import { hasOrganizationAdmin } from "@/lib/rbac/platform-admin";
import type { AgentCatalogRelationship, BuiltinToolDefinition, DynamicAgentConfig } from "@/types/dynamic-agent";
import type { WorkflowConfigVisibility } from "@/types/workflow-config";

export {
  PLATFORM_RESOURCE_KINDS,
  platformResourceRevision,
  platformResourceView,
  type PlatformResourceKind,
} from "@/lib/platform-resource-state.server";

export type PlatformChangeOperation = "create" | "update";
export type PlatformChangeStatus = "pending" | "applying" | "applied" | "cancelled" | "expired" | "uncertain";
export type PlatformResourceListKind = PlatformResourceKind | "owner_team" | "model";
export const PLATFORM_RESOURCE_LIST_LIMIT = 50;

export interface PlatformActor {
  subject: string;
}

type PlatformUser = { email: string; role?: string };
type SessionLike = ResourceAuthzSession & {
  accessToken?: unknown;
  authMethod?: "bearer" | "session";
  isAuthorized?: boolean;
};

export interface PlatformChangeInput {
  kind: PlatformResourceKind;
  operation: PlatformChangeOperation;
  resourceId: string | null;
  changes: Record<string, unknown>;
  reason: string;
  expectedRevision?: string;
  cloneFromAgentId?: string;
}

type PlatformDiff = Record<string, { before: unknown; after: unknown }>;
type PlatformChangeResult = { resource_id: string | null } | RagWebSourceCreateResult;

interface PlatformChangeDocument extends PlatformChangeInput {
  _id: string;
  actor_subject: string;
  diff: PlatformDiff;
  base_revision: string | null;
  clone_source_revision?: string;
  bot_review?: PlatformBotReviewScope & { code_hash: string; slack_buttons?: true; resume_turn?: true; prompt_append?: true };
  status: PlatformChangeStatus;
  created_at: Date;
  updated_at: Date;
  expires_at: Date;
  applied_at?: Date;
  result?: PlatformChangeResult;
}

export interface PlatformProposal {
  change_id: string;
  kind: PlatformResourceKind;
  operation: PlatformChangeOperation;
  resource_id: string | null;
  clone_from_agent_id?: string;
  reason: string;
  status: PlatformChangeStatus;
  diff: PlatformDiff;
  bot_preview?: { confirmation_code: string; diff: string; shared?: true; slack_buttons?: true };
  created_at: Date;
  expires_at: Date;
  applied_at: Date | null;
  result: PlatformChangeResult | null;
}

interface StringIdResource extends Record<string, unknown> {
  _id: string;
  name?: string;
}

interface SkillResource extends Record<string, unknown> {
  id: string;
  name?: string;
  is_system: boolean;
}

interface ScheduleResource extends Record<string, unknown> {
  schedule_id: string;
  title?: string;
  owner_user_id: string;
  owner_sub?: string;
}

export interface PlatformResourceListInput {
  kind: PlatformResourceListKind;
  query?: string;
  limit?: number;
}

interface PlatformResourceSummary {
  resource_id: string;
  name: string;
  provider?: string;
  configuration_source?: "deployment" | "caipe";
  catalog_relationship?: AgentCatalogRelationship;
  created_by_you?: boolean;
  visibility?: "global" | "team" | "private";
  description?: string;
  editable?: boolean;
  can_read?: boolean;
  can_publish?: boolean;
  ingestion_status?: string;
}

const CHANGE_TTL_MS = 24 * 60 * 60 * 1000;
const APPLY_CONFIRMATION_WINDOW_MS = 2 * 60 * 1000;
const MAX_CHANGE_BYTES = 64 * 1024;

export function requirePlatformKnowledgeBases(): void {
  if (!getServerConfig().ragEnabled) throw new ApiError("Knowledge Bases is disabled.", 404, "KNOWLEDGE_BASES_DISABLED");
}

async function requirePlatformSchedules(session: SessionLike): Promise<void> {
  const { schedulerEnabled, schedulerAdminOnly } = getServerConfig();
  if (!schedulerEnabled) throw new ApiError("Schedules are disabled in this deployment.", 404, "SCHEDULES_DISABLED");
  if (schedulerAdminOnly && session.role !== "admin" &&
      !await hasOrganizationAdmin({ sub: typeof session.sub === "string" ? session.sub : undefined, user: session.user ?? undefined })) {
    throw new ApiError("Only admins can manage schedules in this deployment.", 403, "SCHEDULES_ADMIN_ONLY");
  }
}

export function requirePlatformMcpEnabled(): void {
  if (!platformMcpOrigin()) {
    throw new ApiError("Platform MCP is disabled", 404);
  }
}

export function requirePlatformSameOrigin(request: NextRequest): void {
  const expectedOrigin = platformMcpOrigin();
  const fetchSite = request.headers.get("sec-fetch-site");
  if (!expectedOrigin || request.headers.get("origin") !== expectedOrigin ||
      (fetchSite && fetchSite !== "same-origin")) {
    throw new ApiError("Use your signed-in browser session on the same origin", 403);
  }
}

export function requirePlatformBrowserApproval(request: NextRequest, session: SessionLike): void {
  if (request.headers.has("authorization") || session.authMethod !== "session") {
    throw new ApiError("Confirm the proposal in your signed-in chat", 403);
  }
  requirePlatformSameOrigin(request);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function parsePlatformResourceKind(value: unknown): PlatformResourceKind {
  if (!PLATFORM_RESOURCE_KINDS.some(kind => kind === value)) {
    throw new ApiError("Invalid platform resource kind", 400);
  }
  return value as PlatformResourceKind;
}

export function parsePlatformOperation(value: unknown): PlatformChangeOperation {
  if (value !== "create" && value !== "update") throw new ApiError("operation must be create or update", 400);
  return value;
}

export function parsePlatformResourceId(value: unknown): string {
  if (typeof value !== "string" || !PLATFORM_RESOURCE_ID_PATTERN.test(value) || redactPlatformText(value) !== value) {
    throw new ApiError("A valid resource_id is required", 400);
  }
  return value;
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new ApiError(`${field} is required`, 400);
  return value;
}

function validateWorkflowSteps(steps: unknown): void {
  if (!Array.isArray(steps)) throw new ApiError("steps must be an array", 400);
  for (const step of steps) {
    if (!isRecord(step)) throw new ApiError("Each workflow step must be an object", 400);
    if (step.type === "parallel") {
      validateWorkflowSteps(step.steps);
    } else if (step.type !== "step" || step.config_override != null) {
      throw new ApiError("Platform workflow changes require standard steps without runtime overrides", 400);
    }
  }
}

export function validatePlatformChangeInput(input: unknown): PlatformChangeInput {
  if (!isRecord(input)) throw new ApiError("A platform change object is required", 400);
  const kind = parsePlatformResourceKind(input.kind);
  const operation = parsePlatformOperation(input.operation);
  const resourceId = operation === "update" ? parsePlatformResourceId(input.resource_id) : null;
  if (operation === "create" && input.resource_id != null) {
    throw new ApiError("resource_id must be omitted for create proposals", 400);
  }
  let cloneFromAgentId: string | undefined;
  if (input.clone_from_agent_id !== undefined) {
    if (kind !== "agent" || operation !== "create") throw new ApiError("Only a new agent can use a clone source", 400);
    cloneFromAgentId = parsePlatformResourceId(input.clone_from_agent_id);
  }
  if (!isRecord(input.changes) || !Object.keys(input.changes).length) {
    throw new ApiError("changes must be a non-empty JSON object", 400);
  }
  let changes = input.changes;
  const acceptsOwnerTeam = kind === "agent" && operation === "create";
  if (kind === "rag_web_source" && operation !== "create") {
    throw new ApiError("Use Knowledge Bases to manage an existing web source.", 400, "PLATFORM_WEB_SOURCE_CREATE_ONLY");
  }
  if (acceptsOwnerTeam && (Object.hasOwn(changes, "owner_team_id") || Object.hasOwn(changes, "owner_team"))) {
    throw new ApiError("Set changes.owner_team_slug to the slug of an eligible owner team.", 400, "PLATFORM_AGENT_TEAM_FIELD");
  }
  if (acceptsOwnerTeam && Object.hasOwn(changes, "visibility") && changes.visibility !== "team") {
    throw new ApiError("New agents are team-owned in this flow. User-only visibility is unavailable.", 400, "PLATFORM_AGENT_VISIBILITY");
  }
  if (Object.keys(changes).some(field =>
    !MUTABLE_PLATFORM_FIELDS[kind].has(field) && !(acceptsOwnerTeam && field === "owner_team_slug") &&
    !(kind === "agent" && field === "enable_knowledge_base_search")
  )) {
    throw new ApiError("One or more fields cannot be changed through Platform MCP", 400, "PLATFORM_CHANGE_UNSUPPORTED_FIELDS");
  }
  if (Buffer.byteLength(JSON.stringify(changes)) > MAX_CHANGE_BYTES) {
    throw new ApiError("Change payload exceeds the 64 KiB limit", 413);
  }
  const reason = requireNonEmptyString(input.reason, "reason").trim();
  if (reason.length > 2000) throw new ApiError("reason must be between 1 and 2000 characters", 400);
  assertPlatformSecretFree(reason);
  assertPlatformSecretFree(changes);
  if (kind === "rag_web_source") changes = normalizeRagWebSourceChanges(changes);
  if (kind === "rag_collection") changes = validatePlatformRagCollectionChanges(operation, changes);
  if (Object.values(changes).some(value => JSON.stringify(value) !== JSON.stringify(platformSafeView(value)))) {
    throw new ApiError("Every proposed field must fit completely in the review diff", 400);
  }
  const rawRevision = input.expected_revision;
  const expectedRevision = typeof rawRevision === "string" ? rawRevision : undefined;
  if (rawRevision !== undefined && (operation !== "update" ||
      !expectedRevision || !/^[a-f0-9]{64}$/.test(expectedRevision))) {
    throw new ApiError("expected_revision must be a valid revision for an update", 400);
  }
  if (kind === "rag_collection" && operation === "update" && !expectedRevision) {
    throw new ApiError("Inspect the knowledge base and pass its revision before proposing an update.", 400, "PLATFORM_RAG_REVISION_REQUIRED");
  }
  if (kind === "agent" && Object.hasOwn(changes, "enable_knowledge_base_search") &&
      (operation !== "update" || !expectedRevision || changes.enable_knowledge_base_search !== true ||
        !normalizeRagCollectionIds(changes.rag_collection_ids)?.length)) {
    throw new ApiError("Enabling Knowledge Base search requires a reviewed agent update with a nonempty rag_collection_ids list and the inspected revision.", 400,
      "PLATFORM_AGENT_KNOWLEDGE_SCOPE_REQUIRED");
  }
  if (kind === "agent" && Object.hasOwn(changes, "builtin_tools")) {
    const tools = changes.builtin_tools;
    if (!isRecord(tools) || !Object.keys(tools).length || (operation === "update" && !expectedRevision) ||
        Object.values(tools).some(tool => !isRecord(tool) || Object.keys(tool).length !== 1 || typeof tool.enabled !== "boolean")) {
      throw new ApiError("Set builtin_tools to a map of built-in tool IDs with an enabled boolean for each. Pass the inspected revision for updates.",
        400, "PLATFORM_AGENT_BUILTIN_TOOL_FIELDS");
    }
  }
  if (kind === "agent" && Object.hasOwn(changes, "subagents") && !Array.isArray(changes.subagents)) {
    throw new ApiError("subagents must be an array of agent references.", 400, "PLATFORM_AGENT_SUBAGENT_FIELDS");
  }

  if (kind === "agent") validateAgentTextFields(changes);
  if (acceptsOwnerTeam) {
    if (typeof changes.owner_team_slug !== "string" || !changes.owner_team_slug.trim()) {
      throw new ApiError("Choose an eligible owner team before proposing a new agent.", 400, "PLATFORM_AGENT_TEAM_REQUIRED");
    }
    parsePlatformResourceId(changes.owner_team_slug);
    requireNonEmptyString(changes.name, "name");
    if (!cloneFromAgentId || changes.system_prompt !== undefined) requireNonEmptyString(changes.system_prompt, "system_prompt");
  }
  if (kind === "agent" && (changes.model !== undefined || (acceptsOwnerTeam && !cloneFromAgentId))) {
    const model = changes.model;
    if (!isRecord(model) || typeof model.id !== "string" || !model.id.trim() ||
        typeof model.provider !== "string" || !model.provider.trim() ||
        Object.keys(model).some(field => !["id", "provider", "reasoning_effort", "streaming"].includes(field))) {
      throw new ApiError("Set changes.model to an object with the selected model's id and provider.", 400, "PLATFORM_AGENT_MODEL_FIELDS");
    }
  }
  if (kind === "workflow" && (operation === "create" || changes.steps !== undefined)) {
    validateWorkflowSteps(changes.steps);
  }
  if (kind === "schedule" && operation === "create") {
    if (changes.enabled !== undefined) throw new ApiError("New schedules start enabled. Set enabled on updates.", 400);
    for (const field of ["agent_id", "title", "message_template", "cron", "tz"]) {
      requireNonEmptyString(changes[field], field);
    }
  }
  if (kind === "autonomous" && (operation === "create" || changes.trigger !== undefined)) {
    if (!isRecord(changes.trigger) || !["cron", "interval"].includes(String(changes.trigger.type))) {
      throw new ApiError("Platform MCP supports cron and interval task triggers", 400);
    }
  }
  return {
    kind, operation, resourceId, changes, reason,
    ...(expectedRevision && { expectedRevision }),
    ...(cloneFromAgentId && { cloneFromAgentId }),
  };
}

export function platformActor(_user: PlatformUser, session: SessionLike): PlatformActor {
  if (session.isServiceAccount === true || session.principalType === "catalog_api_key" ||
      session.principalType === "skills_api_key") {
    throw new ApiError("Platform changes require a human user identity", 403);
  }
  if (session.isAuthorized === false) throw new ApiError("This account does not have access", 403);
  const subject = typeof session.sub === "string" ? session.sub.trim() : "";
  if (!subject || subject === DEV_AUTH_SUBJECT) throw new ApiError("Sign in to continue", 401);
  return { subject };
}

async function requireAutonomousEntitlement(session: SessionLike): Promise<void> {
  if (!getConfig("autonomousAgentsEnabled")) throw new ApiError("Autonomous agents are disabled", 404);
  const user = subjectFromSession(session);
  if (!user || !(await checkOpenFgaTuple({
    user, relation: "can_automate", object: organizationObjectId(),
  })).allowed) {
    throw new ApiError("Your team is not enabled for Autonomous", 403);
  }
}

export async function requirePlatformCreateAccess(
  kind: PlatformResourceKind,
  session: SessionLike,
  changes: Record<string, unknown>,
): Promise<void> {
  if (kind === "rag_collection" || kind === "rag_web_source") {
    requirePlatformKnowledgeBases();
    if (kind === "rag_collection") await requirePlatformRagCollectionChangeAccess(session, "create", changes);
    else await requireRagWebSourceCreateAccess(session, changes);
    return;
  }
  if (kind === "agent") {
    const slug = parsePlatformResourceId(changes.owner_team_slug);
    const teams = await getCollection<{ slug: string }>("teams");
    if (!await teams.findOne({ slug }, { projection: { _id: 1 } })) {
      throw new ApiError("Owner team not found", 404);
    }
    await requireResourcePermission(session, { type: "team", id: slug, action: "use" });
    await requireReviewableDatasourceIds(null, changes.datasource_ids);
  }
  if ((kind === "skill" || kind === "workflow") && !isMongoDBConfigured) {
    throw new ApiError("This resource requires MongoDB", 503);
  }
  if (kind === "autonomous") await requireAutonomousEntitlement(session);
  if (kind === "schedule") await requirePlatformSchedules(session);
  await requireTargetAgentAccess(kind, changes, session);
}

async function requireTargetAgentAccess(
  kind: PlatformResourceKind,
  changes: Record<string, unknown>,
  session: SessionLike,
  current?: Record<string, unknown>,
): Promise<void> {
  const targetFields = kind === "schedule" ? ["agent_id", "edit_agent_id"]
    : kind === "autonomous" ? ["dynamic_agent_id"] : [];
  for (const field of targetFields) {
    if (changes[field] == null && field === "edit_agent_id") continue;
    if (changes[field] !== undefined) {
      await requireAgentPermission(session, parsePlatformResourceId(changes[field]), "use");
    }
  }
  if (kind === "workflow" && Array.isArray(changes.steps)) {
    const ids = new Set<string>();
    function collect(steps: unknown[]): void {
      for (const step of steps) {
        if (!isRecord(step)) continue;
        if (step.type === "parallel" && Array.isArray(step.steps)) collect(step.steps);
        if (step.type === "step") ids.add(parsePlatformResourceId(step.agent_id));
      }
    }
    collect(changes.steps);
    await Promise.all([...ids].map(id => requireAgentPermission(session, id, "use")));
  }
  if (kind === "agent" && isRecord(changes.model)) {
    const models = await getCollection("llm_models");
    const model = await models.findOne({
      model_id: changes.model.id, provider: changes.model.provider,
    }, { projection: { _id: 1 } });
    if (!model) throw new ApiError("Choose an available model with model discovery", 400, "PLATFORM_MODEL_UNAVAILABLE");
    await requireResourcePermission(session, { type: "llm_model", id: String(model._id), action: "read" });
  }
  if (kind === "agent" && Array.isArray(changes.skills)) {
    await Promise.all([...new Set(changes.skills)].map(id =>
      requireSkillPermission(session, parsePlatformResourceId(id), "read")));
  }
  if (kind === "agent" && Array.isArray(changes.subagents) && changes.subagents.length) {
    const agents = await getCollection<DynamicAgentConfig>("dynamic_agents");
    await requireSubagentSelection(session, current ? current.visibility : "team", changes.subagents, agents);
  }
  if (kind === "agent" && Object.hasOwn(changes, "rag_collection_ids")) {
    await validateRagCollectionSelection(normalizeRagCollectionIds(changes.rag_collection_ids), session);
  }
}

async function requireAgentKnowledgeSearch(
  session: SessionLike, current: Record<string, unknown>, changes: Record<string, unknown>,
) {
  if (!Object.hasOwn(changes, "rag_collection_ids") || !normalizeRagCollectionIds(changes.rag_collection_ids)?.length ||
      agentHasKnowledgeBaseSearch(current)) return;
  if (changes.enable_knowledge_base_search !== true) {
    throw new ApiError("Set enable_knowledge_base_search to true to include the agent's Knowledge Base search tool in this review.",
      400, "PLATFORM_AGENT_KNOWLEDGE_SEARCH_REQUIRED");
  }
  requirePlatformKnowledgeBases();
  const registry = await getCollection("mcp_servers");
  const available = await registry.findOne({
    _id: "knowledge-base", enabled: { $ne: false },
    $or: [{ config_driven: true }, { source: "agentgateway" }],
  } as never, { projection: { _id: 1 } });
  if (!available) throw new ApiError("The platform Knowledge Base search server is unavailable.", 404, "KNOWLEDGE_BASES_DISABLED");
  await requireResourcePermission(session, { type: "mcp_server", id: "knowledge-base", action: "discover" });
}

function taskOwnedBy(user: PlatformUser, session: SessionLike, task: Record<string, unknown>): boolean {
  return typeof task.owner_sub === "string" && task.owner_sub
    ? task.owner_sub === session.sub : task.owner_id === user.email;
}

function ownedScheduleFilter(user: PlatformUser, session: SessionLike) {
  return {
    $or: [
      { owner_sub: typeof session.sub === "string" ? session.sub : "" },
      { owner_sub: { $exists: false }, owner_user_id: user.email },
    ],
  };
}

export async function getWritablePlatformResource(
  kind: PlatformResourceKind,
  resourceId: string,
  user: PlatformUser,
  session: SessionLike,
  request?: NextRequest,
): Promise<Record<string, unknown>> {
  parsePlatformResourceId(resourceId);
  if (kind === "rag_collection") {
    requirePlatformKnowledgeBases();
    return getWritablePlatformRagCollection(session, resourceId);
  }
  if (kind === "rag_web_source") {
    throw new ApiError("Manage existing web sources in Knowledge Bases.", 403, "PLATFORM_WEB_SOURCE_CREATE_ONLY");
  }
  if (kind === "agent") {
    await requireAgentPermission(session, resourceId, "manage");
    await requireAgentPermission(session, resourceId, "write");
    // Reviews expose previous values, so they require the editor's app visibility too.
    const resource = await readDynamicAgentConfig(session, resourceId);
    if (resource.config_driven === true) {
      throw new ApiError("Config-driven agents must be edited in deployment configuration", 403);
    }
    return { ...resource };
  }
  if (kind === "skill") {
    await requireSkillPermission(session, resourceId, "manage");
    await requireSkillPermission(session, resourceId, "write");
    const collection = await getCollection<SkillResource>("agent_skills");
    const resource = await collection.findOne({ id: resourceId });
    if (!resource) throw new ApiError("Skill not found", 404);
    if (!canMutateBuiltinSkill(resource)) throw new ApiError(BUILTIN_LOCKED_MESSAGE, 403);
    return resource;
  }
  if (kind === "workflow") {
    const collection = await getCollection<StringIdResource>("workflow_configs");
    const resource = await collection.findOne({ _id: resourceId });
    if (!resource || resource.owner_id !== user.email) throw new ApiError("Owned workflow not found", 404);
    if (resource.config_driven === true) {
      throw new ApiError("Config-driven workflows must be edited in deployment configuration", 403);
    }
    await requireWorkflowConfigWriteAccess(session, {
      _id: resourceId,
      owner_id: user.email,
      visibility: resource.visibility as WorkflowConfigVisibility,
      shared_with_teams: resource.shared_with_teams as string[] | undefined,
    }, user.email);
    return resource;
  }
  if (kind === "autonomous") {
    if (!request) throw new ApiError("An authenticated request is required for Autonomous", 401);
    await requireAutonomousEntitlement(session);
    const resource = await getAutonomousTasks(request, resourceId);
    if (!isRecord(resource) || !taskOwnedBy(user, session, resource)) {
      throw new ApiError("Owned autonomous task not found", 404);
    }
    return resource;
  }

  await requirePlatformSchedules(session);
  const collection = await getCollection<ScheduleResource>("schedules");
  const resource = await collection.findOne({ schedule_id: resourceId, ...ownedScheduleFilter(user, session) });
  if (!resource) throw new ApiError("Owned schedule not found", 404);
  return resource;
}

function newPlatformRequest(
  request: NextRequest,
  path: string,
  method = "GET",
  body?: Record<string, unknown>,
): NextRequest {
  const headers = new Headers({ "Content-Type": "application/json", "X-Client-Source": "platform-mcp" });
  for (const name of ["authorization", "cookie", "traceparent"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const forwarded = new NextRequest(new URL(path, request.url), {
    method, headers, ...(body && { body: JSON.stringify(body) }),
  });
  const identity = platformMcpRequestIdentity(request);
  if (identity) bindPlatformMcpRequestIdentity(forwarded, identity);
  return forwarded;
}

async function authenticatedRouteData(response: Response): Promise<unknown> {
  if (!response.ok) {
    const message = response.status >= 500 ? "The resource service is unavailable"
      : response.status === 404 ? "The resource was not found"
      : response.status === 403 ? "Your account does not have access to this resource"
      : "The resource request was rejected";
    throw new ApiError(message, response.status);
  }
  const body: unknown = await response.json();
  return isRecord(body) && body.success === true && "data" in body ? body.data : body;
}

export async function platformBuiltinToolDefinitions(request: NextRequest): Promise<BuiltinToolDefinition[]> {
  const path = "/api/dynamic-agents/builtin-tools";
  const route = await import("@/app/api/dynamic-agents/builtin-tools/route");
  const response = await authenticatedRouteData(await route.GET(newPlatformRequest(request, path)));
  if (!isRecord(response) || !Array.isArray(response.tools)) {
    throw new ApiError("Could not read the built-in tools catalog.", 502);
  }
  return response.tools;
}

async function getAutonomousTasks(request: NextRequest, id?: string): Promise<unknown> {
  const segments = id ? ["tasks", id] : ["tasks"];
  const route = await import("@/app/api/autonomous/[...path]/route");
  return authenticatedRouteData(await route.GET(
    newPlatformRequest(request, "/api/autonomous/tasks"),
    { params: Promise.resolve({ path: segments }) },
  ));
}

export function parsePlatformResourceListInput(input: unknown): PlatformResourceListInput {
  if (!isRecord(input)) throw new ApiError("A resource list request is required", 400);
  const kind = input.kind === "owner_team" || input.kind === "model" ? input.kind : parsePlatformResourceKind(input.kind);
  const query = typeof input.query === "string" ? input.query : undefined;
  if (input.query !== undefined && (query === undefined || query.length > 100)) {
    throw new ApiError("query must be a string of at most 100 characters", 400);
  }
  const limit = typeof input.limit === "number" ? input.limit : undefined;
  if (input.limit !== undefined && (limit === undefined || !Number.isInteger(limit) ||
      limit < 1 || limit > PLATFORM_RESOURCE_LIST_LIMIT)) {
    throw new ApiError(`limit must be an integer between 1 and ${PLATFORM_RESOURCE_LIST_LIMIT}`, 400);
  }
  return { kind, query, limit };
}

function resourceName(resourceId: string, name: unknown): PlatformResourceSummary {
  return { resource_id: resourceId, name: redactPlatformText(typeof name === "string" ? name : resourceId).slice(0, 250) };
}

export async function listPlatformResources(
  request: NextRequest,
  input: PlatformResourceListInput,
  identity?: { user: PlatformUser; session: SessionLike },
): Promise<{ kind: PlatformResourceListKind; resources: PlatformResourceSummary[] }> {
  if (!identity) {
    const { getAuthFromBearerOrSession } = await import("@/lib/api-middleware");
    identity = await getAuthFromBearerOrSession(request, { strictOidcBearer: true });
  }
  const { user, session } = identity;
  platformActor(user, session);
  const query = (input.query ?? "").trim().toLowerCase();
  const limit = input.limit ?? 20;
  let resources: PlatformResourceSummary[];
  const matches = (id: string, name?: string) => !query || id.toLowerCase().includes(query) ||
    (typeof name === "string" && name.toLowerCase().includes(query));

  switch (input.kind) {
    case "rag_collection": {
      requirePlatformKnowledgeBases();
      resources = (await listPlatformRagCollections(session)).filter(row =>
        matches(row.resource_id, row.name) || matches(row.resource_id, row.description));
      break;
    }
    case "rag_web_source": {
      resources = await listRagWebSources(request, { query, limit });
      break;
    }
    case "owner_team": {
      const queryString = new URLSearchParams({ q: query, limit: String(limit) });
      const route = await import("@/app/api/dynamic-agents/teams/route");
      const result = await authenticatedRouteData(await route.GET(
        newPlatformRequest(request, `/api/dynamic-agents/teams?${queryString}`), undefined,
      ));
      resources = Array.isArray(result) ? result.filter(team => team.can_own_agents && typeof team.slug === "string")
        .map(team => resourceName(team.slug, team.name)) : [];
      break;
    }
    case "model": {
      const route = await import("@/app/api/dynamic-agents/models/route");
      const result = await authenticatedRouteData(await route.GET(
        newPlatformRequest(request, "/api/dynamic-agents/models"), undefined,
      ));
      resources = Array.isArray(result) ? result.filter(model => typeof model.model_id === "string" &&
        typeof model.provider === "string" && matches(model.model_id, model.name)).map(model => ({
        ...resourceName(model.model_id, model.name),
        provider: redactPlatformText(model.provider).slice(0, 100),
      })) : [];
      break;
    }
    case "agent": {
      const collection = await getCollection<DynamicAgentConfig>("dynamic_agents");
      const filter = query
        ? { $or: ["_id", "name", "description"].map(field => ({
          [field]: { $regex: query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" },
        })) } : {};
      const candidates = collection.find(filter)
        .project<DynamicAgentConfig>({
          _id: 1, name: 1, description: 1, config_driven: 1, visibility: 1,
          owner_id: 1, owner_subject: 1, owner_team_slug: 1, shared_with_teams: 1,
        })
        .sort({ name: 1, _id: 1 });
      const visible: DynamicAgentConfig[] = [];
      let batch: DynamicAgentConfig[] = [];
      for await (const row of candidates) {
        const id = String(row._id ?? "");
        if (id && (matches(id, row.name) || matches(id, row.description))) batch.push(row);
        if (batch.length < PLATFORM_RESOURCE_LIST_LIMIT) continue;
        visible.push(...await filterVisibleCatalogAgents(session, batch));
        batch = [];
        if (visible.length >= limit) break;
      }
      if (batch.length) visible.push(...await filterVisibleCatalogAgents(session, batch));
      const listed = visible.slice(0, limit);
      const relationships = await getAgentCatalogRelationships(session, listed);
      resources = listed.map((row) => ({
        ...resourceName(String(row._id), row.name),
        catalog_relationship: relationships.get(String(row._id))?.relationship,
        created_by_you: relationships.get(String(row._id))?.createdByYou,
        configuration_source: row.config_driven === true ? "deployment" : "caipe",
        ...(["global", "team", "private"].includes(row.visibility) && { visibility: row.visibility }),
      }));
      break;
    }
    case "skill": {
      const collection = await getCollection<SkillResource>("agent_skills");
      const candidates = await collection.find({})
        .project<SkillResource>({ _id: 0, id: 1, name: 1, is_system: 1 }).sort({ name: 1 }).toArray();
      const allowed = await filterResourcesByPermission(
        session, candidates.filter(row => typeof row.id === "string" && matches(row.id, row.name) && canMutateBuiltinSkill(row)),
        { type: "skill", action: "manage", id: row => row.id },
      );
      resources = allowed.map(row => resourceName(row.id, row.name));
      break;
    }
    case "workflow": {
      const collection = await getCollection<StringIdResource>("workflow_configs");
      const rows = await collection.find({ owner_id: user.email, config_driven: { $ne: true } })
        .project<StringIdResource>({ _id: 1, name: 1 }).sort({ name: 1 }).toArray();
      resources = rows.filter(row => typeof row._id === "string" && matches(row._id, row.name))
        .map(row => resourceName(row._id, row.name));
      break;
    }
    case "autonomous": {
      await requireAutonomousEntitlement(session);
      const rows = await getAutonomousTasks(request);
      resources = Array.isArray(rows) ? rows.filter(row =>
        taskOwnedBy(user, session, row) && typeof row.id === "string" && matches(row.id, row.name))
        .map(row => resourceName(row.id, row.name)) : [];
      break;
    }
    case "schedule": {
      await requirePlatformSchedules(session);
      const collection = await getCollection<ScheduleResource>("schedules");
      const rows = await collection.find(ownedScheduleFilter(user, session))
        .project<ScheduleResource>({ _id: 0, schedule_id: 1, title: 1 }).sort({ title: 1 }).toArray();
      resources = rows.filter(row => matches(row.schedule_id, row.title))
        .map(row => resourceName(row.schedule_id, row.title));
      break;
    }
  }
  return {
    kind: input.kind,
    resources: resources.filter(resource => redactPlatformText(resource.resource_id) === resource.resource_id).slice(0, limit),
  };
}

function proposalView(change: PlatformChangeDocument): PlatformProposal {
  return {
    change_id: change._id,
    kind: change.kind,
    operation: change.operation,
    resource_id: change.resourceId,
    ...(change.cloneFromAgentId && { clone_from_agent_id: change.cloneFromAgentId }),
    reason: change.reason,
    status: change.status,
    diff: change.diff,
    created_at: change.created_at,
    expires_at: change.expires_at,
    applied_at: change.applied_at ?? null,
    result: change.result ?? null,
  };
}

async function requireReviewableDatasourceIds(before: unknown, after: unknown) {
  const ids = [before, after].flatMap(value => Array.isArray(value) ? value : []);
  if (!ids.length) return;
  const visible = await safePlatformDatasourceIds(ids);
  if (ids.some(id => !visible.has(id))) {
    throw new ApiError("Some datasource IDs cannot be shown in a proposal. Manage this knowledge scope in the app.", 403,
      "PLATFORM_DATASOURCE_SCOPE_NOT_REVIEWABLE");
  }
}

export function platformProposalSummary(proposal: PlatformProposal, includeReview = true) {
  return {
    change_id: proposal.change_id,
    kind: proposal.kind,
    operation: proposal.operation,
    resource_id: proposal.resource_id,
    ...(proposal.clone_from_agent_id && { clone_from_agent_id: proposal.clone_from_agent_id }),
    status: proposal.status,
    ...(proposal.bot_preview ?? (includeReview && {
      review: {
        kind: proposal.kind, operation: proposal.operation, reason: proposal.reason,
        diff: proposal.diff, expires_at: proposal.expires_at,
      },
    })),
    expires_at: proposal.expires_at,
    result: proposal.result,
  };
}

const SHARED_AGENT_FIELDS = new Set(["model", "enabled", "builtin_tools"]);

function requireSharedBotReviewableChanges({ kind, operation, changes }: PlatformChangeInput, promptAppend = false) {
  // Even a zero-context diff includes removed lines. Only show settings visible to shared inspection.
  if (kind === "agent" && operation === "update" && Object.keys(changes).every(field =>
    SHARED_AGENT_FIELDS.has(field) || (field === "system_prompt" && promptAppend)
  )) return;
  if (kind === "rag_web_source" && operation === "create") return;
  if (kind === "rag_collection" && operation === "create" &&
      Object.keys(changes).every(field => field === "name" || field === "description")) return;
  throw new ApiError(PRIVATE_REVIEW_MESSAGE, 403, "PLATFORM_PRIVATE_REVIEW_REQUIRED");
}

function describeAgentKnowledgeScope(datasources: unknown, collections: unknown): string {
  if (datasources == null && collections == null) return "All sources the caller can search (no agent restriction)";
  if ((Array.isArray(datasources) && datasources.length) || (Array.isArray(collections) && collections.length)) {
    return "Selected sources and collections, subject to the caller's search permissions";
  }
  return "No indexed sources";
}

export async function createPlatformChange(input: PlatformChangeInput & {
  actor: PlatformActor;
  user: PlatformUser;
  session: SessionLike;
  request?: NextRequest;
}, reservedChangeId?: string): Promise<PlatformProposal> {
  // A server-side suggestion reserves its ID before insertion so a retry cannot duplicate the proposal.
  if (reservedChangeId !== undefined && !isPlatformChangeId(reservedChangeId)) {
    throw new ApiError("Invalid reserved proposal ID", 400);
  }
  const { kind, operation, resourceId, reason, actor, user, session, request, cloneFromAgentId } = input;
  let changes = input.changes;
  const chatIdentity = request && platformMcpRequestIdentity(request);
  const botReview = chatIdentity?.botReview;
  const sharedPromptAppend = botReview?.shared && chatIdentity?.sharedPromptAppend;
  if (botReview?.shared) requireSharedBotReviewableChanges(input, sharedPromptAppend);
  let cloneSourceRevision: string | undefined;
  if (cloneFromAgentId) {
    const source = await readDynamicAgentConfig(session, cloneFromAgentId);
    cloneSourceRevision = platformResourceRevision("agent", { ...source });
    const agent = normalizeLegacyDynamicAgentModel(source);
    // Keep the new team's permissions and the canonical creation defaults.
    // Copy explicit knowledge constraints so a copy cannot silently widen them.
    const model = agent.model;
    const defaults = {
      ...(typeof agent.description === "string" && { description: agent.description }),
      system_prompt: agent.system_prompt,
      ...(model && { model: {
        id: model.id,
        provider: model.provider,
        ...(model.reasoning_effort !== undefined && { reasoning_effort: model.reasoning_effort }),
        ...(model.streaming !== undefined && { streaming: model.streaming }),
      } }),
      ...(agent.datasource_ids != null && { datasource_ids: agent.datasource_ids }),
      ...(agent.rag_collection_ids != null && { rag_collection_ids: agent.rag_collection_ids }),
    };
    changes = validatePlatformChangeInput({ kind, operation, reason, changes: { ...defaults, ...changes } }).changes;
  }
  const current = operation === "update"
    ? await getWritablePlatformResource(kind, resourceId!, user, session, request)
    : null;
  const revision = current ? platformResourceRevision(kind, current) : null;
  if (input.expectedRevision && input.expectedRevision !== revision) {
    throw new ApiError("The resource changed after it was inspected. Inspect it again before proposing.", 409);
  }
  if (operation === "create") await requirePlatformCreateAccess(kind, session, changes);
  else if (kind === "rag_collection") {
    await requirePlatformRagCollectionChangeAccess(session, operation, changes, resourceId, current);
  } else {
    await requireTargetAgentAccess(kind, kind === "autonomous" || kind === "schedule"
      ? { ...platformResourceSnapshot(kind, current!), ...changes } : changes, session, current ?? undefined);
    if (kind === "agent" && current) await requireAgentKnowledgeSearch(session, current, changes);
  }
  if (kind === "agent" && current && Object.hasOwn(changes, "datasource_ids")) {
    await requireReviewableDatasourceIds(current.datasource_ids, changes.datasource_ids);
  }
  const builtinToolIds = kind === "agent" && isRecord(changes.builtin_tools) ? Object.keys(changes.builtin_tools) : [];
  if (builtinToolIds.length) {
    if (!request) throw new ApiError("Could not read the built-in tools catalog.", 502);
    const available = new Set((await platformBuiltinToolDefinitions(request)).map(tool => tool.id));
    if (builtinToolIds.some(id => !available.has(id))) {
      throw new ApiError("One or more built-in tools are unavailable. Inspect the agent with tool settings to see supported IDs.",
        400, "PLATFORM_AGENT_BUILTIN_TOOL_FIELDS");
    }
  }

  const now = new Date();
  const diff: PlatformDiff = Object.fromEntries(Object.entries(changes).map(([field, value]) => {
    let before = current?.[field] ?? null;
    if (kind === "agent" && current) {
      if (field === "enable_knowledge_base_search") before = agentHasKnowledgeBaseSearch(current);
      if (field === "builtin_tools") {
        before = Object.fromEntries(builtinToolIds.map(id => [id, { enabled: agentBuiltinToolEnabled(current, id) }]));
      }
    }
    const reviewable = platformSafeView(before);
    if (JSON.stringify(before) !== JSON.stringify(reviewable)) {
      throw new ApiError(`The current ${field} cannot be shown in full. Edit it in the resource settings.`, 409);
    }
    return [field, { before: reviewable, after: platformSafeView(value) }];
  }));
  if (kind === "agent" && current && (diff.datasource_ids || diff.rag_collection_ids)) {
    const before = describeAgentKnowledgeScope(current.datasource_ids, current.rag_collection_ids);
    const after = describeAgentKnowledgeScope(
      diff.datasource_ids ? changes.datasource_ids : current.datasource_ids,
      diff.rag_collection_ids ? changes.rag_collection_ids : current.rag_collection_ids,
    );
    if (before !== after) diff.knowledge_scope = { before, after };
  }
  let botPreview: PlatformProposal["bot_preview"];
  if (botReview) {
    if (!isPlatformBotCall(botReview, "propose_platform_change", {
      kind, operation, resource_id: resourceId, expected_revision: input.expectedRevision, clone_from_agent_id: cloneFromAgentId,
    })) {
      throw new ApiError("This chat can only propose changes to its current agent and Knowledge Bases.", 403);
    }
    if (botReview.shared) await requireBotAgentOwner(session, botReview.agent_id);
    const slackButtons = botReview.surface === "slack" && (botReview.shared || isBotAgentOwner(session,
      kind === "agent" ? current : await (await getCollection<StringIdResource>("dynamic_agents")).findOne(
        { _id: botReview.agent_id }, { projection: { owner_subject: 1, config_driven: 1 } },
      ),
    ));
    let botDiff = diff;
    if (sharedPromptAppend) {
      const prompt = diff.system_prompt;
      if (typeof prompt?.before !== "string" || typeof prompt.after !== "string" ||
          !prompt.after.startsWith(`${prompt.before}\n\n`)) {
        throw new ApiError("The prompt changed after the instruction was prepared. Try preparing it again.", 409);
      }
      botDiff = { ...diff, system_prompt: { before: "", after: prompt.after.slice(prompt.before.length) } };
    }
    const formatted = formatBotChangeDiff(botDiff, input, botReview.shared ? 0 : 1);
    if (!formatted) {
      throw new ApiError("Provide a smaller change that can be reviewed in this chat.", 413, "PLATFORM_BOT_REVIEW_LIMIT");
    }
    botPreview = { confirmation_code: randomOpaqueSecret(6, "hex"), diff: formatted,
      ...(botReview.shared && { shared: true }), ...(slackButtons && { slack_buttons: true }) };
  }
  const document: PlatformChangeDocument = {
    _id: reservedChangeId ?? `chg_${randomUUID()}`,
    kind, operation, resourceId, changes, reason, diff,
    ...(cloneFromAgentId && { cloneFromAgentId, clone_source_revision: cloneSourceRevision }),
    ...(botReview && botPreview && {
      bot_review: { ...botReview, code_hash: opaqueSecretDigest(botPreview.confirmation_code),
        ...(!botReview.shared && { resume_turn: true }),
        ...(botPreview.slack_buttons && { slack_buttons: true }), ...(sharedPromptAppend && { prompt_append: true }) },
    }),
    actor_subject: actor.subject,
    base_revision: revision,
    status: "pending",
    created_at: now,
    updated_at: now,
    expires_at: new Date(now.getTime() + CHANGE_TTL_MS),
  };
  await (await getCollection<PlatformChangeDocument>("platform_changes")).insertOne(document);
  return { ...proposalView(document), ...(botPreview && { bot_preview: botPreview }) };
}

async function getOwnedPlatformChange(
  changeId: string,
  actor: PlatformActor,
): Promise<PlatformChangeDocument> {
  if (!isPlatformChangeId(changeId)) throw new ApiError("Platform change not found", 404);
  const collection = await getCollection<PlatformChangeDocument>("platform_changes");
  const change = await collection.findOne({ _id: changeId, actor_subject: actor.subject });
  if (!change) throw new ApiError("Platform change not found", 404);
  if (change.status === "pending" && new Date(change.expires_at).getTime() <= Date.now()) {
    change.status = "expired";
  } else if (change.status === "applying" && Date.now() - new Date(change.updated_at).getTime() >= APPLY_CONFIRMATION_WINDOW_MS) {
    change.status = "uncertain";
  }
  return change;
}

export async function readPlatformChange(
  changeId: string,
  actor: PlatformActor,
  identity: { user: PlatformUser; session: SessionLike; request: NextRequest },
): Promise<PlatformProposal> {
  const change = await getOwnedPlatformChange(changeId, actor);
  const botReview = platformMcpRequestIdentity(identity.request)?.botReview;
  if (botReview && !belongsToBotChat(change, botReview)) {
    throw new ApiError("The proposal was not found in this thread.", 404);
  }
  await requireProposalAccess(change, identity);
  return proposalView(change);
}

async function requireProposalAccess(
  change: PlatformChangeDocument,
  { user, session, request }: { user: PlatformUser; session: SessionLike; request: NextRequest },
  checkCloneRevision = false,
): Promise<Record<string, unknown> | null> {
  if (change.cloneFromAgentId) {
    const source = await readDynamicAgentConfig(session, change.cloneFromAgentId);
    if (checkCloneRevision && platformResourceRevision("agent", { ...source }) !== change.clone_source_revision) {
      throw new ApiError("The source agent changed after this proposal was created. Prepare a new copy.", 409);
    }
  }
  const resourceId = change.resourceId ?? change.result?.resource_id;
  if (!resourceId) {
    await requirePlatformCreateAccess(change.kind, session, change.changes);
    return null;
  }
  if (change.kind === "rag_web_source") {
    await inspectRagWebSource(request, resourceId);
    return null;
  }
  const resource = await getWritablePlatformResource(change.kind, resourceId, user, session, request);
  if (change.kind === "rag_collection") {
    await requirePlatformRagCollectionChangeAccess(session, change.operation, change.changes, resourceId, resource);
    const before = change.diff.source_ids?.before;
    if (Array.isArray(before) && JSON.stringify(before) !== JSON.stringify(resource.source_ids)) {
      // A rebased collection can no longer identify all members shown in the saved diff.
      await requirePlatformRagCollectionChangeAccess(session, "update", { source_ids: [] }, resourceId,
        { ...resource, source_ids: before });
    }
    return resource;
  }
  await requireTargetAgentAccess(change.kind, change.kind === "autonomous" || change.kind === "schedule"
    ? { ...platformResourceSnapshot(change.kind, resource), ...change.changes } : change.changes, session, resource);
  if (change.kind === "agent") {
    await requireAgentKnowledgeSearch(session, resource, change.changes);
    const before = change.diff.enable_knowledge_base_search?.before;
    if (checkCloneRevision && typeof before === "boolean" && before !== agentHasKnowledgeBaseSearch(resource)) {
      throw new ApiError("The agent's Knowledge Base tools changed. Prepare a new proposal.", 409);
    }
    if (Object.hasOwn(change.changes, "datasource_ids")) {
      await requireReviewableDatasourceIds(change.diff.datasource_ids?.before, change.changes.datasource_ids);
    }
  }
  return resource;
}

async function createSchedule(session: SessionLike, changes: Record<string, unknown>): Promise<Response> {
  const accessToken = typeof session.accessToken === "string" ? session.accessToken.trim() : "";
  if (!accessToken) throw new ApiError("Your session has no access token. Sign in again.", 401);
  const schedulerUrl = (
    process.env.SCHEDULER_URL || process.env.CAIPE_SCHEDULER_URL || "http://caipe-scheduler:8080"
  ).replace(/\/+$/, "");
  const headers = new Headers({ Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" });
  const serviceToken = process.env.SCHEDULER_SERVICE_TOKEN || process.env.CAIPE_SCHEDULER_SERVICE_TOKEN;
  if (serviceToken) headers.set("X-Scheduler-Token", serviceToken);
  return fetch(`${schedulerUrl}/v1/schedules`, {
    method: "POST", headers, body: JSON.stringify(changes), cache: "no-store", redirect: "error",
  });
}

async function canonicalMutation(
  request: NextRequest,
  change: PlatformChangeDocument,
  session: SessionLike,
  current: Record<string, unknown> | null,
): Promise<PlatformChangeResult> {
  const creating = change.operation === "create";
  const method = creating ? "POST" : "PUT";
  const id = change.resourceId;
  const query = id ? `?id=${encodeURIComponent(id)}` : "";
  const mutationRequest = (uri: string, verb = method, body = change.changes) => {
    const nested = newPlatformRequest(request, uri, verb, body);
    setExpectedPlatformRevision(nested, change.base_revision, change.changes.enable_knowledge_base_search === true);
    return nested;
  };
  let response: Response;
  switch (change.kind) {
    case "rag_collection": {
      response = await applyPlatformRagCollectionMutation(mutationRequest(
        id ? `/api/rag/collections/${encodeURIComponent(id)}` : "/api/rag/collections",
        id ? "PATCH" : "POST",
      ), id);
      break;
    }
    case "rag_web_source": {
      return createRagWebSource(request, change.changes);
    }
    case "agent": {
      const route = await import("@/app/api/dynamic-agents/route");
      response = await route[method](mutationRequest(`/api/dynamic-agents${query}`), undefined);
      break;
    }
    case "skill": {
      const route = await import("@/app/api/skills/configs/route");
      response = await route[method](mutationRequest(`/api/skills/configs${query}`), undefined);
      break;
    }
    case "workflow": {
      const route = await import("@/app/api/workflow-configs/route");
      response = await route[method](mutationRequest(`/api/workflow-configs${query}`), undefined);
      break;
    }
    case "autonomous": {
      const route = await import("@/app/api/autonomous/[...path]/route");
      // The canonical endpoint requires an owned task snapshot with its server revision.
      const body = current ? { ...current, ...change.changes, id } : change.changes;
      response = await route[method](mutationRequest("/api/autonomous/tasks", method, body), {
        params: Promise.resolve({ path: id ? ["tasks", id] : ["tasks"] }),
      });
      break;
    }
    case "schedule": {
      if (creating) {
        response = await createSchedule(session, change.changes);
      } else {
        const route = await import("@/app/api/schedules/[id]/route");
        response = await route.PATCH(mutationRequest(`/api/schedules/${id}`, "PATCH"), {
          params: Promise.resolve({ id: id! }),
        });
      }
      break;
    }
  }

  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null);
    const code = isRecord(body) && typeof body.code === "string" ? body.code : undefined;
    const message = response.status < 500 && isRecord(body)
      ? [body.error, body.message, body.detail].find(value => typeof value === "string")
      : undefined;
    throw new ApiError(typeof message === "string" ? redactPlatformText(message).slice(0, 500)
      : `The server could not save the change (HTTP ${response.status})`, response.status, code);
  }
  if (id) return { resource_id: id };
  const data = await authenticatedRouteData(response);
  const createdId = isRecord(data) ? data._id ?? data.id ?? data.schedule_id : undefined;
  return { resource_id: typeof createdId === "string" && PLATFORM_RESOURCE_ID_PATTERN.test(createdId) &&
      redactPlatformText(createdId) === createdId ? createdId : null };
}

type ApplyPlatformChangeInput = {
  changeId: string;
  actor: PlatformActor;
  user: PlatformUser;
  session: SessionLike;
  request: NextRequest;
};

export async function applyPlatformChange(input: ApplyPlatformChangeInput) {
  requirePlatformBrowserApproval(input.request, input.session);
  return applyOwnedPlatformChange(input);
}

function belongsToBotChat(change: PlatformChangeDocument, scope?: PlatformBotReviewScope) {
  const bot = change.bot_review;
  if (!bot && !scope) return true;
  return Boolean(bot && scope && bot.surface === scope.surface &&
    bot.conversation_id === scope.conversation_id && bot.agent_id === scope.agent_id && bot.shared === scope.shared);
}

async function applyOwnedPlatformChange(
  input: ApplyPlatformChangeInput, botScope?: PlatformBotReviewScope,
): Promise<PlatformProposal & { applied_now?: true }> {
  const { changeId, actor, user, session, request } = input;
  const collection = await getCollection<PlatformChangeDocument>("platform_changes");
  const change = await getOwnedPlatformChange(changeId, actor);
  if (!belongsToBotChat(change, botScope)) {
    throw new ApiError("Confirm the proposal in the thread that requested it.", 403);
  }
  if (change.status !== "pending") {
    if (change.status === "applied") {
      await requireProposalAccess(change, input);
      return proposalView(change);
    }
    throw new ApiError(`Platform change is ${change.status} and cannot be applied`, 409);
  }

  if (botScope?.shared) requireSharedBotReviewableChanges(change, change.bot_review?.prompt_append);
  const current = await requireProposalAccess(change, { user, session, request }, true);
  if (current && platformResourceRevision(change.kind, current) !== change.base_revision) {
    throw new ApiError("The resource changed after this proposal was created. Create a new proposal.", 409);
  }

  const now = new Date();
  const claim = await collection.updateOne(
    { _id: changeId, actor_subject: actor.subject, status: "pending", expires_at: { $gt: now } },
    { $set: { status: "applying", updated_at: now } },
  );
  if (claim.modifiedCount !== 1) throw new ApiError("Platform change is no longer pending", 409);

  let result: PlatformChangeResult;
  try {
    result = await canonicalMutation(request, change, session, current);
  } catch (error) {
    // A failed connection or upstream 5xx can follow an accepted write. Keep it
    // non-replayable so retries cannot create a second resource.
    const status = error instanceof ApiError && error.statusCode < 500 ? "pending" : "uncertain";
    await collection.updateOne({ _id: changeId, status: "applying" }, { $set: { status, updated_at: new Date() } });
    throw error;
  }
  const appliedAt = new Date();
  await collection.updateOne(
    { _id: changeId, status: "applying" },
    { $set: { status: "applied", result, applied_at: appliedAt, updated_at: appliedAt } },
  );
  return { ...proposalView({ ...change, status: "applied", result, applied_at: appliedAt }), applied_now: true };
}

export async function cancelPlatformChange(
  changeId: string,
  actor: PlatformActor,
  botScope?: PlatformBotReviewScope,
): Promise<{ change_id: string; status: "cancelled" }> {
  if (!isPlatformChangeId(changeId)) throw new ApiError("Pending platform change not found", 404);
  const collection = await getCollection<PlatformChangeDocument>("platform_changes");
  const now = new Date();
  const result = await collection.findOneAndUpdate(
    {
      _id: changeId, actor_subject: actor.subject, status: "pending", expires_at: { $gt: now },
      ...(botScope ? {
        "bot_review.surface": botScope.surface,
        "bot_review.conversation_id": botScope.conversation_id,
        "bot_review.agent_id": botScope.agent_id,
        "bot_review.shared": botScope.shared ?? { $exists: false },
      } : { bot_review: { $exists: false } }),
    },
    { $set: { status: "cancelled", updated_at: now } },
    { returnDocument: "after" },
  );
  if (!result) throw new ApiError("Pending platform change not found", 404);
  return { change_id: changeId, status: "cancelled" };
}

export async function decidePlatformBotPromptChange(
  request: NextRequest, surface: PlatformBotSurface, conversationId: string,
  code: string, decision: "approve" | "reject", slackThread?: SlackReviewThread,
) {
  const { identity, scope } = await authorizePlatformBotDecision(request, surface, conversationId, slackThread);
  const actor = platformActor(identity.user, identity.session);
  const collection = await getCollection<PlatformChangeDocument>("platform_changes");
  const rows = await collection.find({
    actor_subject: actor.subject,
    "bot_review.surface": scope.surface,
    "bot_review.conversation_id": scope.conversation_id,
    "bot_review.agent_id": scope.agent_id,
    "bot_review.shared": scope.shared ?? { $exists: false },
    ...(slackThread && { "bot_review.slack_buttons": true }),
    "bot_review.code_hash": opaqueSecretDigest(code),
  }).limit(2).toArray();
  if (rows.length !== 1) throw new ApiError("The proposal was not found in this thread.", 404);
  const change = rows[0];
  if (change.bot_review?.slack_buttons && !slackThread) {
    throw new ApiError("Use the buttons on the original Slack review.", 409, "USE_SLACK_REVIEW_BUTTONS");
  }
  const resume = change.bot_review?.resume_turn === true
    ? { resume: { change_id: change._id, agent_id: scope.agent_id } } : {};
  if (change.status === "expired" || change.status === "uncertain") return { status: change.status, ...resume };
  if (change.status === "applying") {
    const current = await getOwnedPlatformChange(change._id, actor);
    if (current.status === "uncertain" || current.status === "applied") return { status: current.status, ...resume };
    throw new ApiError("This change is still being applied.", 409, "PLATFORM_CHANGE_APPLYING");
  }
  const now = new Date();
  if (change.status === "pending" && new Date(change.expires_at) <= now) {
    await collection.updateOne(
      { _id: change._id, status: "pending", expires_at: { $lte: now } },
      { $set: { status: "expired", updated_at: now } },
    );
    return { status: "expired" as const, ...resume };
  }
  if (decision === "reject") {
    const cancelled = change.status !== "cancelled";
    if (cancelled) await cancelPlatformChange(change._id, actor, scope);
    return { status: "cancelled" as const, ...resume };
  }
  bindPlatformMcpRequestIdentity(request, identity);
  try {
    await applyOwnedPlatformChange({ changeId: change._id, actor, ...identity, request }, scope);
    return { status: "applied" as const, ...resume };
  } catch (error) {
    const current = await getOwnedPlatformChange(change._id, actor);
    if (current.status === "uncertain") return { status: "uncertain" as const, ...resume };
    throw error;
  }
}
