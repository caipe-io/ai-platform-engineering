import { ApiError } from "@/lib/api-error";
import { authorize } from "@/lib/authz";
import { getCollection } from "@/lib/mongodb";
import { caipeOrgKey } from "@/lib/rbac/organization";
import { filterResourcesByPermission, requireResourcePermission } from "@/lib/rbac/resource-authz";
import type { IngestionSourceConfig } from "@/types/ingestion-source";
import type { NotificationFollowResource, NotificationFollowType } from "./resource-follows";

const COLLECTION = "notification_resource_follows";

async function canAutomate(subject: string): Promise<boolean> {
  const result = await authorize({
    subject: { type: "user", id: subject },
    resource: { type: "organization", id: caipeOrgKey() },
    action: "automate",
  });
  if (result.retriable || result.reason === "AUTHZ_UNAVAILABLE") {
    throw new ApiError("Authorization service temporarily unavailable.", 503);
  }
  return result.decision === "ALLOW";
}

interface ResourceFollow extends NotificationFollowResource {
  _id: string;
  subject: string;
  enabled: boolean;
  followedAt: Date;
}

/** Use the same permissions as Ingestion Sources and My Tasks. */
export async function requireNotificationResourceAccess(
  subject: string,
  { type, id }: NotificationFollowResource,
): Promise<void> {
  if (type === "ingestion_source") {
    const session = { sub: subject };
    const options = { bypassForOrgAdmin: true };
    // Job metadata is visible through either the search or source-management grant.
    try {
      await requireResourcePermission(session, { type: "data_source", id, action: "read" }, options);
    } catch (error) {
      if (!(error instanceof ApiError) || error.statusCode !== 403) throw error;
      await requireResourcePermission(session, { type, id, action: "read" }, options);
    }
    return;
  } else {
    if (!(await canAutomate(subject))) {
      throw new ApiError("Autonomous agent access is required.", 403);
    }
    await requireResourcePermission({ sub: subject }, { type: "agent", id, action: "use" });
    const agents = await getCollection<{ _id: string }>("dynamic_agents");
    if (await agents.findOne({ _id: id }, { projection: { _id: 1 } })) return;
  }
  throw new ApiError("Notification resource not found.", 404);
}

export async function canReadNotificationResource(
  subject: string,
  resource: NotificationFollowResource,
): Promise<boolean> {
  try {
    await requireNotificationResourceAccess(subject, resource);
    return true;
  } catch (error) {
    if (error instanceof ApiError && (error.statusCode === 403 || error.statusCode === 404)) {
      return false;
    }
    throw error;
  }
}

export async function listFollowedResourceIds(subject: string, type: NotificationFollowType): Promise<string[]> {
  const collection = await getCollection<ResourceFollow>(COLLECTION);
  return collection.find({ subject, type, enabled: true }).map((row) => row.id).toArray();
}

export async function setResourceFollow(
  subject: string,
  resource: NotificationFollowResource,
  enabled: boolean,
): Promise<void> {
  const collection = await getCollection<ResourceFollow>(COLLECTION);
  const filter = { _id: JSON.stringify([subject, resource.type, resource.id]), subject, ...resource };
  if (!enabled) {
    await collection.updateOne(filter, { $set: { enabled: false } });
    return;
  }
  await requireNotificationResourceAccess(subject, resource);
  // A repeated follow keeps its original timestamp. A new follow starts with future events.
  await collection.updateOne(filter, [{
    $set: {
      followedAt: { $cond: [{ $eq: ["$enabled", true] }, "$followedAt", "$$NOW"] },
      enabled: true,
    },
  }], { upsert: true });
}

export async function ingestionSourceName(id: string): Promise<string | undefined> {
  const collection = await getCollection<IngestionSourceConfig>("rag_ingestion_sources");
  const source = await collection.findOne({ source_id: id }, { projection: { name: 1 } });
  return source?.name?.trim().slice(0, 300) || undefined;
}

export async function listResourceFollowerSubjects(
  resource: NotificationFollowResource,
  occurredAt: Date,
): Promise<string[]> {
  const collection = await getCollection<ResourceFollow>(COLLECTION);
  return collection.find({
    ...resource,
    enabled: true,
    followedAt: { $lte: occurredAt },
  }).map((row) => row.subject).toArray();
}

export async function resourceFollowAllowsDelivery(
  subject: string,
  resource: NotificationFollowResource,
  occurredAt: Date,
): Promise<boolean> {
  const collection = await getCollection<ResourceFollow>(COLLECTION);
  const follow = await collection.findOne({
    subject,
    type: resource.type,
    id: resource.id,
    followedAt: { $lte: occurredAt },
    enabled: true,
  });
  return !!follow && await canReadNotificationResource(subject, resource);
}

/** Keep previously delivered entries readable after unfollow while the user has access. */
export async function visibleNotificationResources(subject: string): Promise<NotificationFollowResource[]> {
  const collection = await getCollection<ResourceFollow>(COLLECTION);
  const rows = await collection.find({ subject }).map(({ type, id }) => ({ type, id })).toArray();
  const sources = rows.filter(({ type }) => type === "ingestion_source");
  const agents = rows.filter(({ type }) => type === "autonomous_agent");
  const options = { bypassForOrgAdmin: true };
  const id = (row: NotificationFollowResource) => row.id;
  const checks = await Promise.allSettled([
    sources.length ? filterResourcesByPermission(
      { sub: subject }, sources, { type: "data_source", action: "read", id }, options,
    ) : [],
    sources.length ? filterResourcesByPermission(
      { sub: subject }, sources, { type: "ingestion_source", action: "read", id }, options,
    ) : [],
    agents.length && await canAutomate(subject).catch(() => false)
      ? filterResourcesByPermission({ sub: subject }, agents, { type: "agent", action: "use", id })
      : [],
  ]);
  const visible = new Set(checks.flatMap((result) => result.status === "fulfilled" ? result.value : []));
  return [...visible];
}
