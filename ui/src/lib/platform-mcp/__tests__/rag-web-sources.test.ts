/** @jest-environment node */

import { NextRequest } from "next/server";

import * as ragProxy from "@/app/api/rag/[...path]/route";
import * as canonicalSource from "@/app/api/rag/sources/[sourceId]/route";
import * as canonicalSources from "@/app/api/rag/sources/route";
import { webUrlSourceId } from "@/lib/ingestion-source-id";
import {
  createRagWebSource,
  inspectRagWebSource,
  listRagWebSources,
  normalizeRagWebSourceChanges,
  requireRagWebSourceCreateAccess,
} from "@/lib/platform-mcp/rag-web-sources.server";
import {
  bindPlatformMcpRequestIdentity,
  platformMcpRequestIdentity,
  type PlatformMcpRequestIdentity,
} from "@/lib/platform-mcp/request-identity.server";
import { DEFAULT_RAG_INGESTOR_LIMITS } from "@/lib/rag-ingestor-limits";
import { getRagIngestorLimits } from "@/lib/rag-ingestor-limits.server";
import { requireResourcePermission } from "@/lib/rbac/resource-authz";

jest.mock("@/app/api/rag/sources/route", () => ({ GET: jest.fn(), POST: jest.fn() }));
jest.mock("@/app/api/rag/sources/[sourceId]/route", () => ({ GET: jest.fn() }));
jest.mock("@/app/api/rag/[...path]/route", () => ({ GET: jest.fn() }));
jest.mock("@/lib/config", () => ({ getConfig: jest.fn(() => true) }));
jest.mock("@/lib/rag-ingestor-limits.server", () => ({
  ...jest.requireActual("@/lib/rag-ingestor-limits.server"),
  getRagIngestorLimits: jest.fn(),
}));
jest.mock("@/lib/rbac/resource-authz", () => ({ requireResourcePermission: jest.fn() }));

const url = "https://example.com/docs/";
const input = { name: "Docs", url, crawl_mode: "recursive" };
const sourceId = webUrlSourceId(url);
const jobId = "a31d01ad-74e3-4c9d-9acb-9fc089bd244a";
const session = { sub: "test-user" };
const identity = { session } as PlatformMcpRequestIdentity;

function request() {
  const forwarded = new NextRequest("https://example.org/api/mcp");
  bindPlatformMcpRequestIdentity(forwarded, identity);
  return forwarded;
}

function response(data: unknown, status = 200) {
  return Response.json({ success: true, data }, { status });
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(getRagIngestorLimits).mockResolvedValue(DEFAULT_RAG_INGESTOR_LIMITS);
  jest.mocked(requireResourcePermission).mockResolvedValue(undefined);
});

test.each([
  "https://user:example@example.com/docs",
  "https://example.com/docs?key=example",
  "https://example.com/docs#example",
  "http://localhost/docs",
  "http://docs.local/docs",
  "http://127.0.0.1/docs",
  "http://[::1]/docs",
  "https://example.com:9443/docs",
  "file:///docs",
])("rejects non-public or credential-bearing request form %s", invalidUrl => {
  expect(() => normalizeRagWebSourceChanges({ ...input, url: invalidUrl }))
    .toThrow("Use a public HTTP or HTTPS URL");
});

test("reviews normalized crawl bounds and rejects unsupported settings", () => {
  expect(normalizeRagWebSourceChanges(input)).toEqual({ ...input, max_depth: 2, max_pages: 25 });
  expect(normalizeRagWebSourceChanges({ name: input.name, url })).toEqual({
    name: input.name, url, crawl_mode: "single", max_depth: 1, max_pages: 1,
  });
  expect(() => normalizeRagWebSourceChanges({ ...input, auth_headers: [] })).toThrow();
  expect(() => normalizeRagWebSourceChanges({ ...input, max_depth: "1" })).toThrow();
  expect(() => normalizeRagWebSourceChanges({ ...input, max_depth: 1.5 })).toThrow();
});

test("checks current ingestion limits before a proposal without invoking canonical ingestion", async () => {
  jest.mocked(getRagIngestorLimits).mockResolvedValueOnce({
    ...DEFAULT_RAG_INGESTOR_LIMITS,
    web: { ...DEFAULT_RAG_INGESTOR_LIMITS.web, max_pages: 2 },
  });
  await expect(requireRagWebSourceCreateAccess(session, input)).rejects.toMatchObject({
    code: "RAG_INGESTOR_LIMIT_EXCEEDED",
  });
  expect(requireResourcePermission).toHaveBeenCalledWith(
    session, expect.objectContaining({ type: "organization", action: "ingest" }), { bypassForOrgAdmin: true },
  );
  expect(canonicalSources.POST).not.toHaveBeenCalled();
});

test("applying creates a personal source and queues ingestion through the canonical route", async () => {
  jest.mocked(canonicalSources.POST).mockImplementationOnce(async forwarded => {
    expect(platformMcpRequestIdentity(forwarded)).toBe(identity);
    expect(await forwarded.json()).toMatchObject({
      source_type: "web_url",
      name: input.name,
      url,
      search_team_slugs: [],
      settings: {
        crawl_mode: "recursive",
        max_depth: 2,
        max_pages: 25,
        allow_non_public_urls: false,
        follow_external_links: false,
        render_javascript: false,
        respect_robots_txt: true,
        restrict_to_url_scope: true,
      },
    });
    return response({ source_id: sourceId, status: "ingesting", ingestion_job_id: jobId }, 201);
  });
  await expect(createRagWebSource(request(), input)).resolves.toEqual({
    resource_id: sourceId, ingestion_status: "ingesting", ingestion_job_id: jobId,
  });
  expect(canonicalSources.POST).toHaveBeenCalledTimes(1);
});

test("returns a safe status for a saved source when its ingestion failed", async () => {
  jest.mocked(canonicalSources.POST).mockResolvedValueOnce(
    response({ source_id: sourceId, status: "failed", last_error: "private output" }, 201),
  );
  await expect(createRagWebSource(request(), input)).resolves.toEqual({
    resource_id: sourceId, ingestion_status: "failed",
  });
  expect(canonicalSources.POST).toHaveBeenCalledTimes(1);
});

test("discards free-form upstream errors and only forwards known error codes", async () => {
  jest.mocked(canonicalSources.POST).mockResolvedValueOnce(Response.json({
    success: false, error: "private output", code: "SOURCE_ALREADY_EXISTS",
  }, { status: 409 }));
  await expect(createRagWebSource(request(), input)).rejects.toMatchObject({
    statusCode: 409,
    code: "SOURCE_ALREADY_EXISTS",
    message: "A Knowledge Base source already exists for this URL.",
  });
});

test("lists and inspects only projected metadata using canonical access controls", async () => {
  const source = {
    source_type: "web_url",
    source_id: sourceId,
    name: input.name,
    url,
    status: "ingesting",
    settings: { auth_headers: [{ secret_ref: "example-reference" }] },
    description: "private description",
    ingestion_job_id: jobId,
  };
  const credentialUrl = "https://user:example@example.com/docs";
  const credentialSource = { ...source, source_id: webUrlSourceId(credentialUrl), url: credentialUrl };
  jest.mocked(canonicalSources.GET).mockImplementationOnce(async forwarded => {
    expect(platformMcpRequestIdentity(forwarded)).toBe(identity);
    expect(forwarded.nextUrl.searchParams.get("source_type")).toBe("web_url");
    return response({ sources: [source, credentialSource] });
  });
  const view = { resource_id: sourceId, name: input.name, ingestion_status: "ingesting", ingestion_job_id: jobId };
  await expect(listRagWebSources(request())).resolves.toEqual([view]);
  jest.mocked(canonicalSource.GET).mockImplementationOnce(async (forwarded, ctx) => {
    expect(platformMcpRequestIdentity(forwarded)).toBe(identity);
    expect(await ctx.params).toEqual({ sourceId });
    return response(source);
  });
  jest.mocked(ragProxy.GET).mockImplementationOnce(async (forwarded, ctx) => {
    expect(platformMcpRequestIdentity(forwarded)).toBe(identity);
    expect(await ctx.params).toEqual({ path: ["v1", "job", jobId] });
    return Response.json({ job_id: jobId, datasource_id: sourceId, status: "completed", message: "private output" });
  });
  await expect(inspectRagWebSource(request(), sourceId)).resolves.toEqual({
    ...view, ingestion_status: "active", ingestion_job_status: "completed",
  });
  jest.mocked(canonicalSource.GET).mockResolvedValueOnce(Response.json({ error: "private output" }, { status: 403 }));
  await expect(inspectRagWebSource(request(), sourceId)).rejects.toMatchObject({ statusCode: 403 });
});

test("scans another authorized page when earlier results do not match", async () => {
  jest.mocked(canonicalSources.GET).mockResolvedValueOnce(response({
    sources: [], pagination: { has_more: true },
  }));
  jest.mocked(canonicalSources.GET).mockImplementationOnce(async forwarded => {
    expect(forwarded.nextUrl.searchParams.get("offset")).toBe("100");
    return response({ sources: [{ source_type: "web_url", source_id: sourceId, name: "Docs", url, status: "active" }] });
  });
  await expect(listRagWebSources(request(), { query: "docs", limit: 1 })).resolves.toEqual([
    { resource_id: sourceId, name: "Docs", ingestion_status: "active" },
  ]);
});

test("does not report success when the live job cannot be associated with the source", async () => {
  jest.mocked(canonicalSource.GET).mockResolvedValueOnce(response({
    source_type: "web_url", source_id: sourceId, name: "Docs", url, status: "ingesting", ingestion_job_id: jobId,
  }));
  jest.mocked(ragProxy.GET).mockResolvedValueOnce(Response.json({
    job_id: jobId, datasource_id: "different-source", status: "completed",
  }));
  await expect(inspectRagWebSource(request(), sourceId)).resolves.toMatchObject({
    ingestion_status: "unknown", ingestion_status_reason: "invalid_job_response",
  });
});

test("reports the reason a job status lookup was denied without exposing upstream details", async () => {
  jest.mocked(canonicalSource.GET).mockResolvedValueOnce(response({
    source_type: "web_url", source_id: sourceId, name: "Docs", url, status: "ingesting", ingestion_job_id: jobId,
  }));
  jest.mocked(ragProxy.GET).mockResolvedValueOnce(Response.json({ detail: "private output" }, { status: 401 }));
  await expect(inspectRagWebSource(request(), sourceId)).resolves.toEqual({
    resource_id: sourceId, name: "Docs", ingestion_job_id: jobId,
    ingestion_status: "unknown", ingestion_status_reason: "sign_in_required",
  });
});
