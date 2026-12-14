import { NextRequest } from "next/server";

import { GET as readChange } from "@/app/api/platform/changes/[id]/route";
import { POST as createChange } from "@/app/api/platform/changes/route";
import { POST as inspectResource } from "@/app/api/platform/resources/inspect/route";
import { isPlatformChangeId, PLATFORM_CHANGE_ID_PATTERN } from "@/lib/platform-mcp/change-id";
import { bindPlatformMcpRequestIdentity, type PlatformMcpRequestIdentity } from "@/lib/platform-mcp/request-identity.server";
import { BOT_CONFIRMATION_CODE, BOT_DIFF_MAX_BYTES } from "@/lib/platform-mcp/review";
import { PLATFORM_RESOURCE_KINDS } from "@/lib/platform-resource-state.server";

import { POST as listResources } from "@/app/api/platform/resources/list/route";

type JsonObject = Record<string, unknown>;
type ToolHandler = (request: NextRequest, context: unknown) => Promise<Response>;
type ToolContext = { origin: string; identity: PlatformMcpRequestIdentity };
type ToolProperty = {
  type: "object" | "integer" | "string" | "boolean";
  description?: string;
  enum?: string[];
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  pattern?: string;
};
type ToolArgumentError = { error: string; argument?: string };

const resourceKind = { type: "string", enum: [...PLATFORM_RESOURCE_KINDS] } satisfies ToolProperty;
const resourceId = { type: "string", minLength: 1, maxLength: 230 } satisfies ToolProperty;

function tool(
  name: string,
  description: string,
  properties: Record<string, ToolProperty>,
  required: string[],
  readOnlyHint = true,
) {
  return {
    name,
    description,
    inputSchema: { type: "object", properties, required, additionalProperties: false },
    annotations: { readOnlyHint, destructiveHint: false, idempotentHint: readOnlyHint, openWorldHint: false },
  };
}

export const PLATFORM_TOOLS = [
  tool("whoami", "Show the signed-in CAIPE account used by this connection.", {}, []),
  tool("list_platform_resources",
    "Find resources accessible to the signed-in CAIPE user. Use rag_collection for knowledge bases and rag_web_source for visible web ingestion sources. The resource_id for each eligible owner_team is its slug. Use model to find available models.",
    { kind: { ...resourceKind, enum: [...resourceKind.enum, "owner_team", "model"] }, query: { type: "string", maxLength: 100 },
      limit: { type: "integer", minimum: 1, maximum: 50 } }, ["kind"]),
  tool("inspect_platform_resource",
    "Read permitted resource configuration or check a rag_web_source's current ingestion status. Visible agents and knowledge bases can be read-only.",
    { kind: resourceKind, resource_id: resourceId, include_tool_settings: {
      type: "boolean", description: "For an agent, include the current built-in tool catalog and each tool's enabled state.",
    } }, ["kind", "resource_id"]),
  tool("propose_platform_change",
    "Prepare an inline preview for human confirmation. For knowledge, first create a rag_web_source and check ingestion after approval. Then create or update a private rag_collection and propose attaching it to the agent.",
    { kind: resourceKind, operation: { type: "string", enum: ["create", "update"] }, resource_id: resourceId,
      clone_from_agent_id: { ...resourceId, description: "Readable source agent for a create proposal. Copies its instructions, description, model, and explicit knowledge scope." },
      changes: { type: "object", description: "Changed fields only. For a new agent or copy, set owner_team_slug to the resource_id from list_platform_resources(kind=owner_team). Copies need a name. New agents also need system_prompt and model {id, provider}. To toggle built-in tools, inspect the agent with include_tool_settings and send builtin_tools as a map from the returned tool IDs to {enabled: boolean}. For subagents, pass the complete list of {agent_id, name, description} references, preserving existing entries. New schedules need agent_id, title, cron, tz, and message_template. A rag_web_source create takes name, url, optional crawl_mode (single or recursive), max_pages, and max_depth. A private rag_collection takes name, description, and source_ids. Attach collections to an agent using rag_collection_ids and include enable_knowledge_base_search: true if it needs the built-in search tool." },
      expected_revision: { type: "string", pattern: "^[a-f0-9]{64}$", description: "Revision from inspect_platform_resource. Send it when editing an inspected value." }, reason: { type: "string", minLength: 1, maxLength: 2000 } },
    ["kind", "operation", "changes", "reason"], false),
  tool("get_platform_change", "Check the status and preview of your proposed change.",
    { id: { type: "string", pattern: PLATFORM_CHANGE_ID_PATTERN } }, ["id"]),
];

function bffRequest(context: ToolContext, path: string, input?: JsonObject): NextRequest {
  const request = new NextRequest(new URL(path, context.origin), {
    method: input ? "POST" : "GET",
    headers: { "Content-Type": "application/json" },
    body: input ? JSON.stringify(input) : undefined,
  });
  bindPlatformMcpRequestIdentity(request, context.identity);
  return request;
}

const handlers = new Map<string, { path: string; handle: ToolHandler }>([
  ["list_platform_resources", { path: "/api/platform/resources/list", handle: listResources }],
  ["inspect_platform_resource", { path: "/api/platform/resources/inspect", handle: inspectResource }],
  ["propose_platform_change", { path: "/api/platform/changes", handle: createChange }],
]);

const toolErrors: Record<number, string> = {
  400: "Check the arguments and supported fields for this tool.",
  401: "Reconnect to CAIPE and try again.",
  403: "Your CAIPE user does not have the required access.",
  404: "The resource or proposal is unavailable.",
  409: "The resource or proposal has changed. Inspect its current state before trying again.",
  413: "The change is too large. Submit a smaller change.",
  422: "The proposed configuration failed validation.",
  429: "CAIPE is receiving too many requests. Try again later.",
};
const ownerTeamHint = "Choose an eligible owner team with list_platform_resources(kind=owner_team). Set changes.owner_team_slug to its returned resource_id.";
const proposalValidationErrors = {
  INVALID_AGENT_TEXT: "Set name and system_prompt to nonempty strings when providing them.",
  PLATFORM_AGENT_MODEL_FIELDS: "Set changes.model to {id, provider}, using resource_id and provider from model discovery.",
  PLATFORM_AGENT_TEAM_REQUIRED: ownerTeamHint,
  PLATFORM_AGENT_TEAM_FIELD: ownerTeamHint,
  PLATFORM_AGENT_VISIBILITY: "New agents are team-owned in this flow. User-only visibility is unavailable.",
  PLATFORM_MODEL_UNAVAILABLE: "Choose a model that your account can access.",
  PLATFORM_CHANGE_UNSUPPORTED_FIELDS: "Remove unsupported fields from changes and keep only the requested edits.",
  INVALID_WEB_SOURCE_URL: "Use a public HTTP(S) URL with a domain name and without credentials, a query, or a fragment.",
  INVALID_SOURCE_ID: "Use the source ID returned by rag_web_source discovery.",
  INVALID_COLLECTION_ID: "Use a valid knowledge base name or the collection ID returned by discovery.",
  INVALID_COLLECTION_UPDATE: "Set source_ids to an array of valid datasource IDs.",
  RAG_INGESTOR_LIMIT_EXCEEDED: "Reduce max_pages or max_depth to stay within your deployment's web ingestion limits.",
  PLATFORM_WEB_SOURCE_CREATE_ONLY: "Use create to add a new web source. Manage an existing one in Knowledge Bases.",
  PLATFORM_RAG_REVISION_REQUIRED: "Inspect the knowledge base and pass its revision before proposing the update.",
  PLATFORM_AGENT_KNOWLEDGE_SEARCH_REQUIRED: "Set enable_knowledge_base_search to true alongside rag_collection_ids to include the agent's search tool in the review.",
  PLATFORM_AGENT_BUILTIN_TOOL_FIELDS: "Inspect the agent with include_tool_settings. Set builtin_tools to a map from supported tool IDs to {enabled: boolean} and pass the revision for updates.",
  PLATFORM_AGENT_SUBAGENT_FIELDS: "Set subagents to a list of {agent_id, name, description} references. Use an empty list to clear subagents.",
  PLATFORM_AGENT_KNOWLEDGE_SCOPE_REQUIRED: "Enable Knowledge Base search in an agent update with a nonempty rag_collection_ids list and the revision from inspection.",
  RAG_COLLECTION_NOT_FOUND: "Use the ID of an existing knowledge base returned by discovery.",
};
const knowledgeAccessErrors: Record<string, string> = {
  KNOWLEDGE_BASES_DISABLED: "Knowledge Bases is unavailable in this deployment.",
  PLATFORM_COLLECTION_SHARED: "Use Knowledge Bases to make changes to a shared or published collection.",
  PLATFORM_COLLECTION_HIDDEN_MEMBERS: "Some existing datasource memberships are unavailable to your account. Edit the collection in Knowledge Bases.",
  FORBIDDEN_INGEST_CAPABILITY: "Your account does not have permission to ingest Knowledge Base sources.",
  RAG_COLLECTION_NOT_ACCESSIBLE: "Your account does not have permission to use this knowledge base.",
  DATASOURCE_PUBLISH_FORBIDDEN: "You need Search access to the datasources you add to this knowledge base.",
  PLATFORM_DATASOURCE_SCOPE_NOT_REVIEWABLE: "Some datasource IDs cannot be shown in a proposal. Manage this knowledge scope in CAIPE.",
  PLATFORM_BOT_REVIEW_LIMIT: "Provide a smaller change so the entire diff fits in this chat.",
  PLATFORM_PRIVATE_REVIEW_REQUIRED: "Use a direct message or CAIPE chat to review prompt replacements and knowledge selections.",
};

function toolResult(data: unknown, isError = false) {
  const serialized = JSON.stringify(data);
  const text = Buffer.byteLength(serialized) <= 512 * 1024
    ? serialized
    : JSON.stringify({ error: "The response is too large. Narrow your request or check the resource in CAIPE." });
  return { content: [{ type: "text", text }], isError: isError || text !== serialized };
}

function toolArgumentError(descriptor: (typeof PLATFORM_TOOLS)[number], input: JsonObject): ToolArgumentError | undefined {
  const { properties, required } = descriptor.inputSchema;
  const missing = required.find((argument) => !Object.hasOwn(input, argument));
  if (missing) return { argument: missing, error: `Provide the required argument "${missing}".` };

  for (const [argument, value] of Object.entries(input)) {
    if (!Object.hasOwn(properties, argument)) {
      const supported = Object.keys(properties);
      return { error: supported.length ? `Supported arguments are ${supported.join(", ")}.` : "This tool accepts no arguments." };
    }
    const requirement = argumentRequirement(properties[argument], value);
    if (requirement) return { argument, error: `Argument "${argument}" ${requirement}.` };
  }
}

function argumentRequirement(spec: ToolProperty, value: unknown): string | undefined {
  if (spec.type === "object") return isObject(value) ? undefined : "must be an object";
  if (spec.type === "boolean") return typeof value === "boolean" ? undefined : "must be a boolean";
  if (spec.type === "integer") {
    if (typeof value !== "number" || !Number.isInteger(value)) return "must be an integer";
    if (spec.minimum !== undefined && value < spec.minimum) return `must be at least ${spec.minimum}`;
    if (spec.maximum !== undefined && value > spec.maximum) return `must be at most ${spec.maximum}`;
    return;
  }
  if (typeof value !== "string") return "must be a string";
  const maxLength = spec.maxLength ?? 250;
  if (spec.minLength !== undefined && value.length < spec.minLength) return `must be at least ${spec.minLength} characters`;
  if (value.length > maxLength) return `must be at most ${maxLength} characters`;
  if (spec.enum && !spec.enum.includes(value)) return `must be one of ${spec.enum.join(", ")}`;
  if (spec.pattern && !new RegExp(spec.pattern).test(value)) return `must match the format ${spec.pattern}`;
}

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function callPlatformTool(name: string, input: JsonObject, context: ToolContext) {
  const descriptor = PLATFORM_TOOLS.find((entry) => entry.name === name);
  if (!descriptor) return toolResult({ error: "Unknown platform tool.", status: 400 }, true);
  const invalid = toolArgumentError(descriptor, input);
  if (invalid) return toolResult({ ...invalid, code: "INVALID_TOOL_ARGUMENTS", status: 400 }, true);
  if (name === "whoami") {
    const { email, name } = context.identity.user;
    return toolResult({ email, name });
  }

  try {
    let result: Response;
    if (name === "get_platform_change") {
      const id = String(input.id);
      if (!isPlatformChangeId(id)) return toolResult({ error: "Invalid proposal ID." }, true);
      result = await readChange(bffRequest(context, `/api/platform/changes/${id}`), { params: Promise.resolve({ id }) });
    } else {
      const handler = handlers.get(name);
      if (!handler) return toolResult({ error: "Invalid platform tool." }, true);
      result = await handler.handle(bffRequest(context, handler.path, input), undefined);
    }
    if (!result.ok) {
      if (name === "propose_platform_change" || input.kind === "rag_collection" || input.kind === "rag_web_source") {
        const issue: unknown = await result.json().catch(() => null);
        const code = isObject(issue) ? issue.code : null;
        if (result.status === 400 && typeof code === "string" && Object.hasOwn(proposalValidationErrors, code)) {
          return toolResult({ error: proposalValidationErrors[code as keyof typeof proposalValidationErrors], code, status: 400 }, true);
        }
        if (typeof code === "string" && Object.hasOwn(knowledgeAccessErrors, code)) {
          return toolResult({ error: knowledgeAccessErrors[code], code, status: result.status }, true);
        }
      }
      return toolResult({ error: toolErrors[result.status] ?? "CAIPE could not complete the request.", status: result.status }, true);
    }
    const { data } = await result.json();
    if (isObject(data) && isPlatformChangeId(data.change_id)) {
      if (context.identity.botReview && typeof data.confirmation_code === "string" &&
          BOT_CONFIRMATION_CODE.test(data.confirmation_code) && typeof data.diff === "string" &&
          Buffer.byteLength(data.diff, "utf8") <= BOT_DIFF_MAX_BYTES) {
        return toolResult({
          change_id: data.change_id, status: data.status,
          diff: data.diff, confirmation_code: data.confirmation_code,
          ...(data.shared === true && { shared: true }),
          ...(data.slack_buttons === true && { slack_buttons: true }),
        });
      }
      return toolResult({
        change_id: data.change_id,
        kind: data.kind,
        operation: data.operation,
        resource_id: data.resource_id,
        ...(typeof data.clone_from_agent_id === "string" && { clone_from_agent_id: data.clone_from_agent_id }),
        status: data.status,
        expires_at: data.expires_at,
        result: isObject(data.result) ? {
          resource_id: data.result.resource_id,
          ...(data.kind === "rag_web_source" && (data.result.ingestion_status === "ingesting" || data.result.ingestion_status === "failed") && {
            ingestion_status: data.result.ingestion_status,
            ...(typeof data.result.ingestion_job_id === "string" && { ingestion_job_id: data.result.ingestion_job_id }),
          }),
        } : null,
        ...(isObject(data.review) && { review: data.review }),
        ...(data.status === "pending" && !context.identity.botReview && {
          review_url: new URL(`/platform/changes/${data.change_id}`, context.origin).href,
          review_command: `Review ${data.change_id}`,
        }),
      });
    }
    return toolResult(data ?? null);
  } catch {
    return toolResult({ error: "CAIPE could not complete the request.", status: 503 }, true);
  }
}
