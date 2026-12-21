/** @jest-environment node */

import { NextRequest } from "next/server";

import { webUrlSourceId } from "@/lib/ingestion-source-id";
import {
  applyPlatformRagCollectionMutation,
  getWritablePlatformRagCollection,
  inspectPlatformRagCollection,
  listPlatformRagCollections,
  requirePlatformRagCollectionChangeAccess,
  validatePlatformRagCollectionChanges,
} from "../rag-collections.server";

const mockGetCollection = jest.fn();
const mockRequire = jest.fn();
const mockFilter = jest.fn();
const mockCreateCollection = jest.fn();
const mockUpdateCollection = jest.fn();

jest.mock("@/app/api/rag/collections/route", () => ({
  POST: (...args: unknown[]) => mockCreateCollection(...args),
}));
jest.mock("@/app/api/rag/collections/[id]/route", () => ({
  PATCH: (...args: unknown[]) => mockUpdateCollection(...args),
}));

jest.mock("@/lib/mongodb", () => ({
  getCollection: (...args: unknown[]) => mockGetCollection(...args),
}));
jest.mock("@/lib/rbac/resource-authz", () => ({
  requireResourcePermission: (...args: unknown[]) => mockRequire(...args),
  filterResourcesByPermission: (...args: unknown[]) => mockFilter(...args),
}));

const session = { sub: "example-user" };
const privateCollection = {
  _id: "private-example",
  name: "Private example",
  owner_subject: session.sub,
  global_read: false,
  maintainer_team_slugs: [],
  reader_team_slugs: [],
  source_ids: ["source-visible", "source-withheld"],
  updated_at: "2026-01-01T00:00:00.000Z",
};
const shared = { ...privateCollection, _id: "shared", global_read: true };
const undiscoverable = { ...privateCollection, _id: "hidden" };

beforeEach(() => {
  jest.clearAllMocks();
  mockGetCollection.mockResolvedValue({
    find: jest.fn().mockReturnValue({
      project: jest.fn().mockReturnThis(),
      sort: jest.fn().mockReturnThis(),
      toArray: jest.fn().mockResolvedValue([privateCollection, shared, undiscoverable]),
    }),
    findOne: jest.fn(async ({ _id }) => _id === "shared" ? shared : privateCollection),
  });
  mockRequire.mockResolvedValue(undefined);
  mockFilter.mockImplementation(async (_session, rows, permission) => {
    if (permission.type === "data_source") return rows.filter((row: { source_id: string }) => row.source_id === "source-visible");
    if (permission.action === "discover") return rows.filter((row: { _id: string }) => row._id !== "hidden");
    return rows;
  });
});

it("lists discoverable collections with use and editing permissions", async () => {
  expect(await listPlatformRagCollections(session)).toEqual([
    { resource_id: "private-example", name: "Private example", can_read: true, can_publish: true, editable: true },
    { resource_id: "shared", name: "Private example", can_read: true, can_publish: false, editable: false },
  ]);
});

it("shows only authorized source ids in the inspection and still detects hidden membership changes", async () => {
  const result = await inspectPlatformRagCollection(session, privateCollection._id);
  expect(result.resource).toEqual({ name: "Private example", source_ids: ["source-visible"] });
  expect(result.can_publish).toBe(false);
  expect(result.editable).toBe(true);
  expect(mockRequire).toHaveBeenCalledWith(
    session, { type: "rag_collection", id: privateCollection._id, action: "discover" }, { bypassForOrgAdmin: true },
  );
  const altered = { ...privateCollection, source_ids: ["source-visible", "different-hidden-source"] };
  mockGetCollection.mockResolvedValue({ findOne: jest.fn().mockResolvedValue(altered) });
  const changed = await inspectPlatformRagCollection(session, privateCollection._id);
  expect(changed.resource).toEqual(result.resource);
  expect(changed.revision).not.toBe(result.revision);
});

it("checks authorized web memberships against stored URLs before inspection or a reviewed replacement", async () => {
  const checkedUrl = "https://example.com/docs/";
  const legacyUrl = "https://example.org/docs?access_token=example";
  const valid = webUrlSourceId(checkedUrl);
  const legacy = webUrlSourceId(legacyUrl);
  const unresolved = webUrlSourceId("https://example.org/old-docs/");
  const unauthorized = webUrlSourceId("https://example.org/private-docs/");
  const sourceIds = ["source-visible", valid, legacy, unresolved, unauthorized];
  const findWebSources = jest.fn().mockReturnValue({
    project: jest.fn().mockReturnThis(),
    toArray: jest.fn().mockResolvedValue([
      { source_id: valid, url: checkedUrl },
      { source_id: legacy, url: legacyUrl },
    ]),
  });
  mockGetCollection.mockImplementation(async (name: string) => name === "rag_ingestion_sources"
    ? { find: findWebSources }
    : { findOne: jest.fn().mockResolvedValue({ ...privateCollection, source_ids: sourceIds }) });
  mockFilter.mockImplementation(async (_session, rows, permission) => (
    permission.type === "data_source" ? rows.filter((row: { source_id: string }) => row.source_id !== unauthorized) : rows
  ));

  const inspection = await inspectPlatformRagCollection(session, privateCollection._id);
  expect(inspection.resource.source_ids).toEqual(["source-visible", valid]);
  expect(inspection.can_publish).toBe(false);
  expect(findWebSources).toHaveBeenCalledWith({ source_id: { $in: [valid, legacy, unresolved] }, source_type: "web_url" });
  await expect(requirePlatformRagCollectionChangeAccess(
    session, "update", { source_ids: [valid] }, privateCollection._id, { source_ids: [valid, legacy] },
  )).rejects.toThrow("Review changes to this datasource list in Knowledge Bases");
  await expect(requirePlatformRagCollectionChangeAccess(
    session, "update", { source_ids: [valid, legacy] }, privateCollection._id, { source_ids: [valid] },
  )).rejects.toThrow("Review changes to this datasource list in Knowledge Bases");
});

it("requires a personal collection and prevents replacing undisclosed memberships", async () => {
  await expect(getWritablePlatformRagCollection(session, shared._id)).rejects.toMatchObject({
    code: "PLATFORM_COLLECTION_SHARED",
  });
  const current = await getWritablePlatformRagCollection(session, privateCollection._id);
  await expect(requirePlatformRagCollectionChangeAccess(
    session, "update", { source_ids: [] }, privateCollection._id, current,
  )).rejects.toMatchObject({ code: "PLATFORM_COLLECTION_HIDDEN_MEMBERS" });
  await requirePlatformRagCollectionChangeAccess(session, "update", { name: "Renamed" }, privateCollection._id, current);
  expect(mockRequire).toHaveBeenCalledWith(
    session, { type: "rag_collection", id: privateCollection._id, action: "manage" }, { bypassForOrgAdmin: true },
  );
});

it("normalizes source references and requires a valid creation name", () => {
  expect(validatePlatformRagCollectionChanges("create", {
    name: " Private example ", description: " ", source_ids: ["source/a", "source/a"],
  })).toEqual({ name: "Private example", description: null, source_ids: ["source/a"] });
  expect(() => validatePlatformRagCollectionChanges("create", { name: "!" })).toThrow("Knowledge base id is invalid");
  expect(() => validatePlatformRagCollectionChanges("update", { source_ids: ["../source"] })).toThrow("valid ids");
});

it("passes the reviewed caller request through to the canonical collection routes", async () => {
  const create = new NextRequest("https://example.test/api/rag/collections", { method: "POST" });
  const update = new NextRequest("https://example.test/api/rag/collections/private-example", { method: "PATCH" });
  mockCreateCollection.mockResolvedValue(new Response(null, { status: 201 }));
  mockUpdateCollection.mockResolvedValue(new Response(null, { status: 200 }));

  expect((await applyPlatformRagCollectionMutation(create)).status).toBe(201);
  expect(mockCreateCollection.mock.calls[0][0]).toBe(create);
  expect((await applyPlatformRagCollectionMutation(update, "private-example")).status).toBe(200);
  expect(mockUpdateCollection.mock.calls[0][0]).toBe(update);
  await expect(mockUpdateCollection.mock.calls[0][1].params).resolves.toEqual({ id: "private-example" });
});
