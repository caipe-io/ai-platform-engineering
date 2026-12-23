import { isIP } from "node:net";
import { NextRequest } from "next/server";

import { ApiError } from "@/lib/api-error";
import { getConfig } from "@/lib/config";
import { optionalWebSettings } from "@/lib/ingestion-source-config";
import { webUrlSourceId } from "@/lib/ingestion-source-id";
import { getCollection } from "@/lib/mongodb";
import {
  bindPlatformMcpRequestIdentity,
  platformMcpRequestIdentity,
} from "@/lib/platform-mcp/request-identity.server";
import { assertPlatformSecretFree, redactPlatformText } from "@/lib/platform-resource-state.server";
import { enforceRagIngestorLimits, getRagIngestorLimits } from "@/lib/rag-ingestor-limits.server";
import { caipeOrgKey } from "@/lib/rbac/organization";
import { requireResourcePermission, type ResourceAuthzSession } from "@/lib/rbac/resource-authz";
import type { IngestionSourceStatus } from "@/types/ingestion-source";

const CREATE_FIELDS = new Set(["name", "url", "crawl_mode", "max_pages", "max_depth"]);
const SOURCE_ID = /^src_[A-Za-z0-9_]+_[a-f0-9]{12}$/;
const URL_DERIVED_SOURCE_ID = /^src_https?_/i;
const JOB_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const STATUSES = new Set(["pending", "active", "disabled", "ingesting", "failed"]);
const SOURCE_PATH = "/api/rag/sources";

export type RagWebSourceChanges = Record<string, unknown> & {
  name: string;
  url: string;
  crawl_mode: "single" | "recursive";
  max_pages: number;
  max_depth: number;
};

export interface RagWebSourceCreateResult {
  resource_id: string;
  ingestion_status: "ingesting" | "failed";
  ingestion_job_id?: string;
}

export interface RagWebSourceView {
  resource_id: string;
  name: string;
  ingestion_status: IngestionSourceStatus | "unknown";
  ingestion_job_id?: string;
  ingestion_job_status?: keyof typeof JOB_STATES;
  ingestion_status_reason?: "sign_in_required" | "access_denied" | "job_unavailable" | "service_unavailable" | "invalid_job_response";
}

const JOB_STATUS_ERRORS: Partial<Record<number, RagWebSourceView["ingestion_status_reason"]>> = {
  401: "sign_in_required",
  403: "access_denied",
  404: "job_unavailable",
};

const JOB_STATES = {
  pending: "pending",
  in_progress: "ingesting",
  completed: "active",
  completed_with_errors: "active",
  terminated: "failed",
  failed: "failed",
} as const;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function parsePublicWebUrl(value: unknown): string {
  const url = typeof value === "string" ? value.trim() : "";
  const invalid = () => new ApiError(
    "Use a public HTTP or HTTPS URL with a domain name and without credentials, a query, or a fragment.",
    400,
    "INVALID_WEB_SOURCE_URL",
  );
  // Admission here is syntactic. The canonical ingestor checks public DNS
  // resolution on the source and on its downloader requests.
  if (!/^https?:\/\/[^/]/i.test(url) || /[\s\\?#;]|%(?:2e|2f|5c|25)/i.test(url)) throw invalid();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw invalid();
  }
  const hostname = parsed.hostname;
  if (parsed.username || parsed.password || url.slice(url.indexOf("//") + 2).split("/")[0].includes("@") ||
    parsed.port || isIP(hostname) ||
    !/^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z][a-z\d-]*$/i.test(hostname) ||
    /\.(?:internal|localhost|local|lan|home|test|invalid|onion)$/i.test(hostname)) {
    throw invalid();
  }
  const normalized = parsed.href;
  if (webUrlSourceId(normalized).length > 192) {
    throw new ApiError("The URL is too long for a Knowledge Base source.", 400, "INVALID_SOURCE_ID");
  }
  assertPlatformSecretFree(normalized);
  return normalized;
}

export function normalizeRagWebSourceChanges(changes: Record<string, unknown>): RagWebSourceChanges {
  if (Object.keys(changes).some(field => !CREATE_FIELDS.has(field))) {
    throw new ApiError("Web source changes accept name, url, crawl_mode, max_pages, and max_depth.", 400);
  }
  const name = typeof changes.name === "string" ? changes.name.trim() : "";
  if (!name || name.length > 120) {
    throw new ApiError("Provide a web source name of at most 120 characters.", 400);
  }
  const mode = changes.crawl_mode === undefined ? "single" : changes.crawl_mode;
  if (mode !== "single" && mode !== "recursive") {
    throw new ApiError("crawl_mode must be single or recursive.", 400);
  }
  const defaults = mode === "single" ? { pages: 1, depth: 1 } : { pages: 25, depth: 2 };
  for (const field of ["max_depth", "max_pages"] as const) {
    const value = changes[field];
    if (value !== undefined && (typeof value !== "number" || (mode === "single" && value !== 1))) {
      throw new ApiError(`${field} must be an integer${mode === "single" ? " equal to 1 for single-page ingestion" : ""}.`, 400);
    }
  }
  assertPlatformSecretFree(name);
  const url = parsePublicWebUrl(changes.url);
  const settings = optionalWebSettings({
    crawl_mode: mode,
    max_pages: changes.max_pages ?? defaults.pages,
    max_depth: changes.max_depth ?? defaults.depth,
  });
  return { name, url, crawl_mode: mode, max_pages: settings.max_pages, max_depth: settings.max_depth };
}

function requireRagEnabled(): void {
  if (!getConfig("ragEnabled")) throw new ApiError("Knowledge Bases are disabled.", 404, "KNOWLEDGE_BASES_DISABLED");
}

async function sourcePayload(changes: RagWebSourceChanges): Promise<Record<string, unknown>> {
  const limits = await getRagIngestorLimits();
  const defaultChunkSize = Math.min(10_000, limits.shared.max_chunk_size);
  const payload = {
    source_type: "web_url",
    name: changes.name,
    url: changes.url,
    search_team_slugs: [],
    default_chunk_size: defaultChunkSize,
    default_chunk_overlap: Math.min(2_000, limits.shared.max_chunk_overlap, defaultChunkSize - 1),
    reload_interval: Math.min(Math.max(86_400, limits.shared.min_reload_interval_seconds),
      limits.shared.max_reload_interval_seconds),
    settings: {
      crawl_mode: changes.crawl_mode,
      max_pages: changes.max_pages,
      max_depth: changes.max_depth,
      render_javascript: false,
      allow_non_public_urls: false,
      follow_external_links: false,
      respect_robots_txt: true,
      restrict_to_url_scope: true,
      page_load_timeout: Math.min(15, limits.web.max_page_load_timeout_seconds),
      download_delay: Math.min(Math.max(1, limits.web.min_download_delay_seconds),
        limits.web.max_download_delay_seconds),
      concurrent_requests: Math.min(2, limits.web.max_concurrent_requests),
    },
  };
  enforceRagIngestorLimits("web_url", payload, limits);
  return payload;
}

export async function requireRagWebSourceCreateAccess(
  session: ResourceAuthzSession,
  changes: Record<string, unknown>,
): Promise<void> {
  requireRagEnabled();
  await requireResourcePermission(
    session,
    { type: "organization", id: caipeOrgKey(), action: "ingest" },
    { bypassForOrgAdmin: true },
  );
  await sourcePayload(normalizeRagWebSourceChanges(changes));
}

function requestWithIdentity(request: NextRequest, path: string, body?: Record<string, unknown>): NextRequest {
  const headers = new Headers({ "Content-Type": "application/json", "X-Client-Source": "platform-mcp" });
  for (const name of ["authorization", "cookie", "traceparent"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const forwarded = new NextRequest(new URL(path, request.url), {
    method: body ? "POST" : "GET",
    headers,
    ...(body && { body: JSON.stringify(body) }),
  });
  const identity = platformMcpRequestIdentity(request);
  if (identity) bindPlatformMcpRequestIdentity(forwarded, identity);
  return forwarded;
}

async function routeData(response: Response): Promise<Record<string, unknown>> {
  const body = record(await response.json().catch(() => undefined));
  if (!response.ok) {
    const safeErrors: Record<string, string> = {
      SOURCE_ALREADY_EXISTS: "A Knowledge Base source already exists for this URL.",
      FORBIDDEN_INGEST_CAPABILITY: "You do not have permission to create Knowledge Base sources.",
      RAG_INGESTOR_LIMIT_EXCEEDED: "The web source exceeds a configured Knowledge Base ingestion limit.",
      INVALID_SOURCE_ID: "The URL cannot be represented as a Knowledge Base source identifier.",
      INVALID_SOURCE_PAYLOAD: "Knowledge Bases rejected the web source settings.",
    };
    const code = typeof body?.code === "string" && Object.hasOwn(safeErrors, body.code) ? body.code : undefined;
    const message = (code && safeErrors[code]) ||
      (response.status === 404 ? "Web source not found."
        : response.status === 401 ? "Sign in to access Knowledge Bases."
        : response.status === 403 ? "You do not have permission to access this web source."
        : "Knowledge Bases could not complete the request.");
    throw new ApiError(message, response.status, code);
  }
  const data = body?.success === true && record(body.data);
  if (!data) throw new ApiError("Knowledge Bases returned an unexpected response.", 502);
  return data;
}

function safeJobId(value: unknown): string | undefined {
  return typeof value === "string" && JOB_ID.test(value) ? value : undefined;
}

export async function createRagWebSource(
  request: NextRequest,
  changes: Record<string, unknown>,
): Promise<RagWebSourceCreateResult> {
  requireRagEnabled();
  const normalized = normalizeRagWebSourceChanges(changes);
  const payload = await sourcePayload(normalized);
  const route = await import("@/app/api/rag/sources/route");
  const data = await routeData(await route.POST(requestWithIdentity(request, SOURCE_PATH, payload), undefined));
  const resourceId = webUrlSourceId(normalized.url);
  if (data.source_id !== resourceId || (data.status !== "ingesting" && data.status !== "failed")) {
    throw new ApiError("Knowledge Bases could not confirm the created web source.", 502);
  }
  const jobId = safeJobId(data.ingestion_job_id);
  return {
    resource_id: resourceId,
    ingestion_status: data.status,
    ...(jobId && { ingestion_job_id: jobId }),
  };
}

function isSafeWebSourceId(id: string, url: unknown): boolean {
  if (typeof url !== "string" || id.length > 192 || !SOURCE_ID.test(id)) return false;
  // RAG source IDs incorporate URL components. Omit older sources whose IDs
  // could carry credentials or query values even though the URL is withheld.
  try {
    parsePublicWebUrl(url);
  } catch {
    return false;
  }
  return webUrlSourceId(url) === id;
}

/** Check already-authorized IDs for disclosure through the Platform MCP API. */
export async function safePlatformDatasourceIds(sourceIds: readonly unknown[]): Promise<Set<string>> {
  const safe = new Set<string>();
  const web = new Set<string>();
  for (const id of sourceIds) {
    if (typeof id !== "string" || redactPlatformText(id) !== id) continue;
    if (URL_DERIVED_SOURCE_ID.test(id)) web.add(id);
    else safe.add(id);
  }
  if (web.size > 0) {
    const configs = await getCollection<{ source_id: string; source_type: string; url?: string }>("rag_ingestion_sources");
    const sources = await configs.find({ source_id: { $in: [...web] }, source_type: "web_url" })
      .project<{ source_id: string; url?: string }>({ _id: 0, source_id: 1, url: 1 }).toArray();
    for (const source of sources) {
      if (isSafeWebSourceId(source.source_id, source.url)) safe.add(source.source_id);
    }
  }
  return safe;
}

function sourceView(data: unknown): RagWebSourceView | undefined {
  const source = record(data);
  if (!source || source.source_type !== "web_url" || typeof source.source_id !== "string" ||
    !isSafeWebSourceId(source.source_id, source.url) || typeof source.status !== "string" || !STATUSES.has(source.status)) return;
  const jobId = safeJobId(source.ingestion_job_id);
  const name = typeof source.name === "string" ? redactPlatformText(source.name).slice(0, 120) : "Web source";
  return {
    resource_id: source.source_id,
    name,
    ...(jobId && { ingestion_job_id: jobId }),
    ingestion_status: source.status as IngestionSourceStatus,
  };
}

export async function listRagWebSources(
  request: NextRequest,
  options: { query?: string; limit?: number } = {},
): Promise<RagWebSourceView[]> {
  requireRagEnabled();
  const route = await import("@/app/api/rag/sources/route");
  const query = options.query?.trim().toLowerCase() ?? "";
  const limit = options.limit ?? 50;
  const views: RagWebSourceView[] = [];
  const pageSize = 100;
  for (let offset = 0; offset < 4 * pageSize && views.length < limit; offset += pageSize) {
    const data = await routeData(await route.GET(requestWithIdentity(
      request, `${SOURCE_PATH}?source_type=web_url&limit=${pageSize}&offset=${offset}`,
    ), undefined));
    if (!Array.isArray(data.sources)) throw new ApiError("Knowledge Bases returned an unexpected response.", 502);
    for (const source of data.sources) {
      const view = sourceView(source);
      if (view && (!query || view.name.toLowerCase().includes(query) || view.resource_id.includes(query))) {
        views.push(view);
      }
    }
    if (record(data.pagination)?.has_more !== true) break;
  }
  return views.slice(0, limit);
}

async function currentIngestionStatus(request: NextRequest, source: RagWebSourceView): Promise<RagWebSourceView> {
  const jobId = source.ingestion_job_id;
  if (!jobId) return source;
  const route = await import("@/app/api/rag/[...path]/route");
  const response = await route.GET(requestWithIdentity(request, `/api/rag/v1/job/${jobId}`), {
    params: Promise.resolve({ path: ["v1", "job", jobId] }),
  });
  if (!response.ok) {
    return { ...source, ingestion_status: "unknown",
      ingestion_status_reason: JOB_STATUS_ERRORS[response.status] ?? "service_unavailable" };
  }
  const job = record(await response.json().catch(() => undefined));
  if (!job || job.job_id !== jobId || job.datasource_id !== source.resource_id ||
    typeof job.status !== "string" || !Object.hasOwn(JOB_STATES, job.status)) {
    return { ...source, ingestion_status: "unknown", ingestion_status_reason: "invalid_job_response" };
  }
  const status = job.status as keyof typeof JOB_STATES;
  return { ...source, ingestion_status: JOB_STATES[status], ingestion_job_status: status };
}

export async function inspectRagWebSource(
  request: NextRequest,
  resourceId: string,
): Promise<RagWebSourceView> {
  requireRagEnabled();
  if (!SOURCE_ID.test(resourceId) || resourceId.length > 192) throw new ApiError("Web source not found.", 404);
  const route = await import("@/app/api/rag/sources/[sourceId]/route");
  const data = await routeData(await route.GET(
    requestWithIdentity(request, `${SOURCE_PATH}/${encodeURIComponent(resourceId)}`),
    { params: Promise.resolve({ sourceId: resourceId }) },
  ));
  const view = sourceView(data);
  if (!view || view.resource_id !== resourceId) throw new ApiError("Web source not found.", 404);
  return currentIngestionStatus(request, view);
}
