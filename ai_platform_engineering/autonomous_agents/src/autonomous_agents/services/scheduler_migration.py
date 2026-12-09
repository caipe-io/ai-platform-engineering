"""Idempotent scheduler cutover. Original records remain as migration receipts.

Disable the legacy service when enabling startup migration. Validate the whole
source set before writing, fence each source before copying its requests, and
never replay work that may already have produced external effects.
"""

import argparse
import asyncio
import json
from datetime import datetime, timedelta, timezone
from typing import Any

from pymongo import ReturnDocument

from autonomous_agents.models import CronTrigger, TaskDefinition
from autonomous_agents.services.mongo import MongoService, TaskAlreadyExistsError
from autonomous_agents.services.schedule_triggers import new_cursor
from autonomous_agents.services.schedule_validation import validate_trigger_frequency

_FIELD_NAMES = {"title": "name", "agent_id": "dynamic_agent_id", "message_template": "prompt", "cron": "trigger", "tz": "trigger"}


def _changed_fields(fields: list[str]) -> list[str]:
    return sorted({_FIELD_NAMES.get(field, field) for field in fields})


async def _reconcile_deleted_schedules(mongo: MongoService) -> None:
    """Fence imports left behind by a crash after a concurrent user deletion."""
    source = mongo._require_primary()[mongo.settings.scheduler_schedules_collection]
    async for deleted in source.find({"autonomous_task_deleted_at": {"$exists": True}}):
        schedule_id = deleted["schedule_id"]
        query = {
            "_id": deleted.get("autonomous_task_id", schedule_id),
            "migration.source": "scheduler",
            "migration.schedule_id": schedule_id,
        }
        # Match the migration identity atomically so unrelated native tasks
        # cannot be deleted. Persist the normal disabled tombstone first;
        # cleanup remains retryable if another database failure interrupts it.
        fenced = await mongo._tasks().find_one_and_update(
            {**query, "deletion_pending": {"$ne": True}},
            {"$set": {"deletion_pending": True, "enabled": False}, "$inc": {"revision": 1}},
            return_document=ReturnDocument.AFTER,
        )
        if fenced is None:
            fenced = await mongo._tasks().find_one({**query, "deletion_pending": True})
        if fenced is not None:
            await mongo._try_task_cleanup(fenced)


def convert_schedule(doc: dict[str, Any]) -> TaskDefinition:
    if not doc.get("owner_sub") or not doc.get("owner_user_id"):
        raise ValueError(f"Schedule {doc['schedule_id']} has no verified owner identity")
    trigger = CronTrigger(schedule=doc["cron"], timezone=doc["tz"], semantics="unix")
    versions = []
    for version in doc.get("versions", []):
        versions.append(
            {
                "version": version.get("version", 1),
                "superseded_at": version.get("superseded_at"),
                "changed_fields": _changed_fields(version.get("changed_fields", [])),
                "definition": {
                    "name": (version.get("title") or "").strip() or (doc.get("title") or "").strip() or doc.get("agent_name") or doc["agent_id"],
                    "dynamic_agent_id": version["agent_id"],
                    "prompt": version["message_template"],
                    "trigger": {
                        "type": "cron",
                        "schedule": version["cron"],
                        "timezone": version["tz"],
                        "semantics": "unix",
                    },
                    "enabled": version.get("enabled", True),
                    "attributes": version.get("attributes", {}),
                    "edit_agent_id": version.get("edit_agent_id"),
                },
            }
        )
    return TaskDefinition(
        id=doc["schedule_id"],
        name=(doc.get("title") or "").strip() or doc.get("agent_name") or doc["agent_id"],
        dynamic_agent_id=doc["agent_id"],
        prompt=doc["message_template"],
        trigger=trigger,
        enabled=doc.get("enabled", True),
        owner_id=doc["owner_user_id"],
        owner_sub=doc["owner_sub"],
        attributes=doc.get("attributes", {}),
        edit_agent_id=doc.get("edit_agent_id"),
        created_at=doc["created_at"],
        updated_at=doc["updated_at"],
        version=doc.get("version", 1),
        misfire_grace_seconds=600,
        retry_limit=2,
        last_run={
            "status": "success" if doc["last_run"]["status"] == "ok" else "failed",
            "started_at": doc["last_run"]["ts"],
            "error": doc["last_run"].get("error"),
        }
        if doc.get("last_run")
        else None,
        versions=versions,
        migration={
            "source": "scheduler",
            "schedule_id": doc["schedule_id"],
            "migrated_at": datetime.now(timezone.utc).isoformat(),
            "last_run": doc.get("last_run"),
            "events": doc.get("events", []),
        },
    )


async def migrate_schedules(mongo: MongoService, *, dry_run: bool = False) -> int:
    settings = mongo.settings
    db = mongo._require_primary()
    source = db[settings.scheduler_schedules_collection]
    one_offs = db[settings.scheduler_one_off_runs_collection]
    delayed = db[settings.mongodb_delayed_runs_collection]
    tasks = []
    documents = [doc async for doc in source.find({"autonomous_task_deleted_at": {"$exists": False}, "$or": [
        {"execution_backend": {"$ne": "autonomous"}}, {"autonomous_migration_pending": True},
    ]})]
    agent_ids = list({doc["agent_id"] for doc in documents if not (doc.get("title") or "").strip()})
    agent_names = {
        str(agent["_id"]): agent.get("name")
        async for agent in db.dynamic_agents.find({"_id": {"$in": agent_ids}}, {"name": 1})
    }
    for doc in documents:
        # The old UI displayed the target agent's name for an untitled job.
        # Resolve it in one batch so the imported task remains recognizable.
        if not (doc.get("title") or "").strip():
            doc["agent_name"] = agent_names.get(doc["agent_id"])
        if not doc.get("owner_sub"):
            # Older scheduler records persisted only an email. Reuse the
            # platform's verified identity mapping, rejecting ambiguity rather
            # than assigning a task to a guessed or newly provisioned user.
            subjects = set()
            async for user in db[settings.scheduler_users_collection].find({"email": doc.get("owner_user_id")}):
                for subject in (user.get("keycloak_sub"), user.get("metadata", {}).get("keycloak_sub")):
                    if subject:
                        subjects.add(subject)
            if len(subjects) == 1:
                doc["owner_sub"] = subjects.pop()
        tasks.append(convert_schedule(doc))
    for task in tasks:
        if task.enabled:
            validate_trigger_frequency(task.trigger, settings.minimum_schedule_interval_seconds)
            cursor = new_cursor(task, datetime.now(timezone.utc) + timedelta(milliseconds=1))
            if cursor is None or cursor["due_at"] is None:
                raise ValueError(f"Schedule {task.id} does not produce any run times")
        existing = await mongo.get_task(task.id)
        if existing and (not existing.migration or existing.migration.get("schedule_id") != task.id):
            raise ValueError(f"Autonomous task ID collision: {task.id}")
    task_by_id = {task.id: task for task in tasks}
    requests = [row async for row in one_offs.find(
        {"schedule_id": {"$in": list(task_by_id)}}, {"one_off_run_id": 1, "schedule_id": 1},
    )]
    request_by_id = {row["one_off_run_id"]: row for row in requests}
    if len(request_by_id) != len(requests):
        raise ValueError("Duplicate Scheduler one-off IDs")
    request_ids = list(request_by_id)
    for start in range(0, len(request_ids), 1000):
        async for existing in delayed.find({"_id": {"$in": request_ids[start:start + 1000]}}):
            incoming = request_by_id[existing["_id"]]
            task = task_by_id[incoming["schedule_id"]]
            if existing.get("task_id") != task.id or existing.get("owner_id") not in (None, task.owner_id):
                raise ValueError(f"Autonomous one-off ID collision: {existing['_id']}")
    if dry_run:
        return len(tasks)
    # A previous process can die after inserting a replacement for a task
    # concurrently deleted by its owner, before its post-create check runs.
    # Reconcile these excluded source rows before startup loads any tasks.
    await _reconcile_deleted_schedules(mongo)
    # Older migration builds completed the parent receipt without fencing its
    # one-off records. Backfill only source markers, never native definitions.
    async for completed in source.find({"execution_backend": "autonomous"}, {"schedule_id": 1}):
        await one_offs.update_many({"schedule_id": completed["schedule_id"]}, {"$set": {"execution_backend": "autonomous"}})
    # Normalize only historical field labels from earlier migration builds.
    # Compare-and-swap preserves any concurrent user edit and its new version.
    async for existing in mongo._tasks().find({"migration.source": "scheduler"}):
        versions = [{**version, "changed_fields": _changed_fields(version.get("changed_fields", []))}
                    for version in existing.get("versions", [])]
        if versions != existing.get("versions", []):
            await mongo._tasks().update_one(
                {"_id": existing["_id"], "versions": existing.get("versions", [])}, {"$set": {"versions": versions}},
            )
    migrated = 0
    for task, original in zip(tasks, documents, strict=True):
        # First fence the source with its version and a durable, automatic time.
        # A competing importer reuses the winning timestamp instead of moving
        # the boundary or resetting an already-created native cursor.
        cutover = original.get("autonomous_cutover_at") or datetime.now(timezone.utc)
        query = {
            "schedule_id": task.id,
            "autonomous_task_deleted_at": {"$exists": False},
            "autonomous_cutover_at": original.get("autonomous_cutover_at", {"$exists": False}),
        }
        for field in ("version", "updated_at"):
            query[field] = original.get(field, {"$exists": False})
        fenced = await source.find_one_and_update(
            query,
            {"$set": {"execution_backend": "autonomous", "autonomous_task_id": task.id,
                      "autonomous_migration_pending": True, "autonomous_cutover_at": cutover}},
            return_document=ReturnDocument.AFTER,
        )
        if fenced is None:
            fenced = await source.find_one({"schedule_id": task.id})
            if fenced is None or fenced.get("autonomous_task_deleted_at"):
                continue
            if any(fenced.get(field) != original.get(field) for field in ("version", "updated_at")):
                raise ValueError(f"Schedule changed during migration: {task.id}")
            if fenced.get("execution_backend") != "autonomous" or not fenced.get("autonomous_cutover_at"):
                raise ValueError(f"Schedule could not be fenced: {task.id}")
            cutover = fenced["autonomous_cutover_at"]
        await one_offs.update_many({"schedule_id": task.id}, {"$set": {"execution_backend": "autonomous"}})
        raw = await mongo._tasks().find_one({"_id": task.id})
        if raw and raw.get("deletion_pending"):
            continue
        inserted = False
        try:
            await mongo.create_task(task, schedule_from=cutover + timedelta(milliseconds=1))
            inserted = True
        except TaskAlreadyExistsError:
            # Never overwrite a user's edits while resuming an interrupted copy.
            existing = await mongo.get_task(task.id)
            if existing and (not existing.migration or existing.migration.get("schedule_id") != task.id):
                raise ValueError(f"Autonomous task ID collision: {task.id}") from None
        # A deletion can finish after fencing but before create_task returns.
        if await source.find_one({"schedule_id": task.id, "autonomous_task_deleted_at": {"$exists": True}}):
            if inserted:
                await mongo._tasks().delete_one({
                    "_id": task.id, "migration.source": "scheduler",
                    "migration.migrated_at": task.migration["migrated_at"],
                })
            continue
        if inserted:
            migrated += 1
        async for original_run in one_offs.find({"schedule_id": task.id}):
            doc = {key: value for key, value in original_run.items() if key != "_id"}
            doc.update({"_id": doc["one_off_run_id"], "task_id": task.id,
                        "owner_id": task.owner_id, "owner_sub": task.owner_sub})
            # Legacy domain retry counters were runner context, not automatic
            # transport retries. Carry them through native metadata unchanged.
            doc["metadata"] = {**(doc.get("metadata") or {}), **{
                field: doc[field] for field in ("retry_num", "retry_limit") if doc.get(field) is not None
            }}
            if doc.get("status") in {"claimed", "fired"} or (
                doc.get("status") == "pending" and doc["run_at"] <= max(cutover, datetime.now(timezone.utc))
            ):
                doc.update({
                    "migration_status": doc["status"], "status": "failed",
                    "error": "Run overlapped Scheduler cutover and was not replayed. Review its chat before using Run now.",
                    "completed_at": datetime.now(timezone.utc),
                })
            await delayed.update_one({"_id": doc["_id"]}, {"$setOnInsert": doc}, upsert=True)
        await db.autonomous_migrations.update_one(
            {"_id": task.owner_sub},
            {"$setOnInsert": {"owner_id": task.owner_id, "migrated_at": datetime.now(timezone.utc)},
             "$addToSet": {"task_ids": task.id}}, upsert=True,
        )
        await source.update_one({"schedule_id": task.id}, {"$unset": {"autonomous_migration_pending": ""}})
    return migrated


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="Apply the validated migration. Default is read-only.")
    args = parser.parse_args()
    mongo = MongoService()
    if not await mongo.connect(ensure_indexes=args.apply):
        raise RuntimeError("Could not connect to MongoDB")
    try:
        count = await migrate_schedules(mongo, dry_run=not args.apply)
        print(json.dumps({"mode": "apply" if args.apply else "dry-run", "schedules": count}))
    finally:
        mongo.disconnect()


if __name__ == "__main__":
    asyncio.run(main())
