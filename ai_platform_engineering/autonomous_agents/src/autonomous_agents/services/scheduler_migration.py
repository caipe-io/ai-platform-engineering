"""Idempotent scheduler cutover. Original records remain as migration receipts.

Enable only after quiescing the legacy scheduler and its runners. Validation
of the complete source set happens before writing, so an unresolved owner or
in-flight one-off prevents a partial cutover.
"""

import argparse
import asyncio
import json
from datetime import datetime, timezone
from typing import Any

from autonomous_agents.models import CronTrigger, TaskDefinition
from autonomous_agents.services.mongo import MongoService, TaskAlreadyExistsError
from autonomous_agents.services.schedule_triggers import new_cursor
from autonomous_agents.services.schedule_validation import validate_trigger_frequency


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
                "changed_fields": version.get("changed_fields", []),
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
    documents = [doc async for doc in source.find({"execution_backend": {"$ne": "autonomous"}})]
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
    # Fail before writing if the operator has not drained runners. Never replay
    # a request whose external side effects may already have happened.
    if await one_offs.find_one({"status": {"$in": ["claimed", "fired"]}}):
        raise ValueError("Drain in-flight scheduler one-offs before enabling migration")
    for task in tasks:
        if task.enabled:
            validate_trigger_frequency(task.trigger, settings.minimum_schedule_interval_seconds)
            cursor = new_cursor(task, settings.scheduler_migration_cutover_at or datetime.now(timezone.utc))
            if cursor is None or cursor["due_at"] is None:
                raise ValueError(f"Schedule {task.id} does not produce any run times")
        existing = await mongo.get_task(task.id)
        if existing and (not existing.migration or existing.migration.get("schedule_id") != task.id):
            raise ValueError(f"Autonomous task ID collision: {task.id}")
    if dry_run:
        return len(tasks)
    migrated = 0
    for task in tasks:
        try:
            await mongo.create_task(task, schedule_from=settings.scheduler_migration_cutover_at)
            migrated += 1
        except TaskAlreadyExistsError:
            # Resume a validated migration after interruption. One-off copying
            # and source fencing must still finish for an existing definition.
            pass
        async for original in one_offs.find({"schedule_id": task.id}):
            doc = {key: value for key, value in original.items() if key != "_id"}
            doc.update(
                {
                    "_id": doc["one_off_run_id"],
                    "task_id": task.id,
                    "owner_id": task.owner_id,
                    "owner_sub": task.owner_sub,
                }
            )
            await delayed.update_one({"_id": doc["_id"]}, {"$setOnInsert": doc}, upsert=True)
        await db.autonomous_migrations.update_one(
            {"_id": task.owner_sub},
            {
                "$setOnInsert": {"owner_id": task.owner_id, "migrated_at": datetime.now(timezone.utc)},
                "$addToSet": {"task_ids": task.id},
            },
            upsert=True,
        )
        await source.update_one(
            {"schedule_id": task.id},
            {"$set": {"execution_backend": "autonomous", "autonomous_task_id": task.id}},
        )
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
