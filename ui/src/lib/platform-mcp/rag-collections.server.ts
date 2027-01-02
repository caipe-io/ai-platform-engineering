import type { NextRequest } from "next/server";

import { ApiError } from "@/lib/api-error";
import { getCollection } from "@/lib/mongodb";
import { safePlatformDatasourceIds } from "@/lib/platform-mcp/rag-web-sources.server";
import {
  platformResourceRevision,
  platformResourceView,
  platformSafeView,
  redactPlatformText,
} from "@/lib/platform-resource-state.server";
import {
  isPersonalRagCollection,
  normalizeRagCollectionSourceIds,
  ragCollectionSlug,
  requirePersonalRagCollection,
  requireRagCollectionCreateAccess,
  requireSearchableRagCollectionSources,
  requireVisibleRagCollectionMembers,
  searchableDatasourceIdsForCollectionPublishing,
} from "@/lib/rag-collections.server";
import {
  filterResourcesByPermission,
  requireResourcePermission,
  type ResourceAuthzSession,
} from "@/lib/rbac/resource-authz";
import {
  RAG_COLLECTION_ID_PATTERN,
  RAG_COLLECTIONS_COLLECTION,
  type RagCollection,
} from "@/types/rag-collection";

const permissionOptions = { bypassForOrgAdmin: true };

type RagCollectionSession = ResourceAuthzSession & { accessToken?: unknown; org?: unknown };

function validId(id: string): boolean {
  return RAG_COLLECTION_ID_PATTERN.test(id) && redactPlatformText(id) === id;
}

function requireId(id: string): void {
  if (!validId(id)) throw new ApiError("Knowledge base id is invalid", 400, "INVALID_COLLECTION_ID");
}

function requireEditor(session: ResourceAuthzSession, row: RagCollection): void {
  if (session.isServiceAccount === true) {
    throw new ApiError(
      "Service accounts cannot modify knowledge-base collections",
      403,
      "SERVICE_ACCOUNT_COLLECTION_MUTATION_FORBIDDEN",
    );
  }
  requirePersonalRagCollection(row);
}

async function readRagCollection(session: ResourceAuthzSession, id: string): Promise<RagCollection> {
  requireId(id);
  await requireResourcePermission(session, { type: "rag_collection", id, action: "discover" }, permissionOptions);
  const row = await (await getCollection<RagCollection>(RAG_COLLECTIONS_COLLECTION)).findOne({ _id: id });
  if (!row) throw new ApiError("Knowledge base not found", 404, "COLLECTION_NOT_FOUND");
  return row;
}

async function collectionPermissions(session: ResourceAuthzSession, rows: RagCollection[]) {
  const personal = session.isServiceAccount === true ? [] : rows.filter(isPersonalRagCollection);
  const [readable, writable, manageable] = await Promise.all([
    filterResourcesByPermission(session, rows, {
      type: "rag_collection", action: "read", id: (row) => row._id,
    }, permissionOptions),
    filterResourcesByPermission(session, personal, {
      type: "rag_collection", action: "write", id: (row) => row._id,
    }, permissionOptions),
    filterResourcesByPermission(session, personal, {
      type: "rag_collection", action: "manage", id: (row) => row._id,
    }, permissionOptions),
  ]);
  const readIds = new Set(readable.map((row) => row._id));
  const writeIds = new Set(writable.map((row) => row._id));
  const manageIds = new Set(manageable.map((row) => row._id));
  return (id: string) => ({
    can_read: readIds.has(id),
    can_publish: writeIds.has(id),
    editable: manageIds.has(id),
  });
}

export async function listPlatformRagCollections(session: ResourceAuthzSession) {
  const candidates = await (await getCollection<RagCollection>(RAG_COLLECTIONS_COLLECTION))
    .find({}).project<RagCollection>({
      _id: 1, name: 1, description: 1,
      owner_subject: 1, reader_team_slugs: 1, maintainer_team_slugs: 1, global_read: 1,
    }).sort({ name: 1 }).toArray();
  const rows = await filterResourcesByPermission(session, candidates.filter((row) => validId(row._id)), {
    type: "rag_collection", action: "discover", id: (row) => row._id,
  }, permissionOptions);
  const permissions = await collectionPermissions(session, rows);
  return rows.map((row) => ({
    resource_id: row._id,
    name: redactPlatformText(row.name ?? row._id).slice(0, 80),
    ...(typeof row.description === "string" && { description: redactPlatformText(row.description).slice(0, 500) }),
    ...permissions(row._id),
  }));
}

export async function inspectPlatformRagCollection(session: ResourceAuthzSession, id: string) {
  const row = await readRagCollection(session, id);
  const sourceIds = row.source_ids ?? [];
  const [permissions, readable] = await Promise.all([
    collectionPermissions(session, [row]),
    searchableDatasourceIdsForCollectionPublishing(session, sourceIds),
  ]);
  const safe = await safePlatformDatasourceIds(sourceIds.filter((sourceId) => readable.has(sourceId)));
  const visibleSources = sourceIds.filter((sourceId) => safe.has(sourceId));
  const resource = platformResourceView("rag_collection", { ...row, source_ids: visibleSources });
  resource.source_ids = Array.isArray(resource.source_ids)
    ? resource.source_ids.filter((sourceId) => safe.has(sourceId) && sourceId !== "[truncated]")
    : [];
  const canReviewMembers = JSON.stringify(resource.source_ids) === JSON.stringify(sourceIds);
  const access = permissions(id);
  return {
    resource,
    revision: platformResourceRevision("rag_collection", { ...row }),
    ...access,
    can_publish: access.can_publish && canReviewMembers,
  };
}

export async function getWritablePlatformRagCollection(
  session: ResourceAuthzSession,
  id: string,
): Promise<Record<string, unknown>> {
  const row = await readRagCollection(session, id);
  requireEditor(session, row);
  await requireResourcePermission(session, { type: "rag_collection", id, action: "write" }, permissionOptions);
  return { ...row };
}

export function validatePlatformRagCollectionChanges(
  operation: "create" | "update",
  changes: Record<string, unknown>,
): Record<string, unknown> {
  const normalized = { ...changes };
  if (operation === "create" || Object.hasOwn(changes, "name")) {
    const name = typeof changes.name === "string" ? changes.name.trim() : "";
    if (!name || name.length > 80) {
      throw new ApiError("name must be between 1 and 80 characters", 400, "INVALID_NAME");
    }
    if (operation === "create") requireId(ragCollectionSlug(name));
    normalized.name = name;
  }
  if (Object.hasOwn(changes, "description")) {
    const description = typeof changes.description === "string" ? changes.description.trim() : changes.description;
    if (description !== null && (typeof description !== "string" || description.length > 500)) {
      throw new ApiError("description must be a string of at most 500 characters or null", 400, "INVALID_DESCRIPTION");
    }
    normalized.description = description || null;
  }
  if (Object.hasOwn(changes, "source_ids")) {
    const sourceIds = normalizeRagCollectionSourceIds(changes.source_ids);
    if (JSON.stringify(platformSafeView(sourceIds)) !== JSON.stringify(sourceIds)) {
      throw new ApiError("Review changes to this datasource list in Knowledge Bases", 400);
    }
    normalized.source_ids = sourceIds;
  }
  return normalized;
}

export async function requirePlatformRagCollectionChangeAccess(
  session: RagCollectionSession,
  operation: "create" | "update",
  changes: Record<string, unknown>,
  id?: string | null,
  current?: Record<string, unknown> | null,
): Promise<void> {
  if (operation === "create") {
    await requireRagCollectionCreateAccess(session);
  } else {
    if (!id || !current) throw new ApiError("Knowledge base not found", 404, "COLLECTION_NOT_FOUND");
    if (Object.hasOwn(changes, "name") || Object.hasOwn(changes, "description")) {
      await requireResourcePermission(session, { type: "rag_collection", id, action: "manage" }, permissionOptions);
    }
  }

  if (!Array.isArray(changes.source_ids)) return;
  const members = Array.isArray(current?.source_ids) ? current.source_ids as string[] : [];
  await requireVisibleRagCollectionMembers(session, members);
  if (current && Array.isArray(current.source_ids) &&
      JSON.stringify(platformResourceView("rag_collection", current).source_ids) !== JSON.stringify(members)) {
    throw new ApiError("Review changes to this datasource list in Knowledge Bases", 400);
  }
  const memberIds = new Set(members);
  await requireSearchableRagCollectionSources({
    ...session,
    accessToken: typeof session.accessToken === "string" ? session.accessToken : undefined,
    org: typeof session.org === "string" ? session.org : undefined,
  }, changes.source_ids.filter((sourceId: string) => !memberIds.has(sourceId)));
  const reviewIds = [...members, ...changes.source_ids];
  const safe = await safePlatformDatasourceIds(reviewIds);
  if (reviewIds.some((sourceId) => !safe.has(sourceId))) {
    throw new ApiError("Review changes to this datasource list in Knowledge Bases", 400);
  }
}

export async function applyPlatformRagCollectionMutation(request: NextRequest, id?: string | null): Promise<Response> {
  if (id) {
    requireId(id);
    const route = await import("@/app/api/rag/collections/[id]/route");
    return route.PATCH(request, { params: Promise.resolve({ id }) });
  }
  const route = await import("@/app/api/rag/collections/route");
  return route.POST(request, undefined);
}
