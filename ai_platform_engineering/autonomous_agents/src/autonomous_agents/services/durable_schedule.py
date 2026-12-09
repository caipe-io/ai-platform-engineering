"""Persist scheduled fires before execution and resume the cursor after restart.

The service has one scheduler process. Unique slot IDs and a compare-and-swap
cursor also protect admission if the recovery tick overlaps an APScheduler wake.
"""

import logging
import math
from datetime import datetime, timedelta, timezone
from uuid import NAMESPACE_URL, uuid5

from autonomous_agents.models import CronTrigger, IntervalTrigger
from autonomous_agents.services.mongo import get_mongo_service
from autonomous_agents.services.schedule_triggers import build_trigger, new_cursor
from autonomous_agents.services.schedule_validation import validate_trigger_frequency

logger = logging.getLogger("autonomous_agents")


async def dispatch_due_schedule(task_id: str) -> None:
    mongo = get_mongo_service()
    db = mongo._require_primary()
    tasks = db[mongo.settings.mongodb_tasks_collection]
    queue = mongo._delayed_runs()
    now = datetime.now(timezone.utc)
    doc = await tasks.find_one({"_id": task_id, "enabled": True, "schedule_cursor.due_at": {"$lte": now}})
    if doc is None:
        return
    try:
        task = await mongo._doc_to_task(doc)
        if isinstance(task.trigger, (CronTrigger, IntervalTrigger)):
            validate_trigger_frequency(task.trigger, mongo.settings.minimum_schedule_interval_seconds)
        trigger = build_trigger(task)
    except ValueError:
        logger.exception("[%s] Invalid durable schedule", task_id)
        return
    due = doc["schedule_cursor"]["due_at"]
    if trigger is None:
        return
    boundary = now - timedelta(seconds=task.misfire_grace_seconds)
    if due < boundary:
        if isinstance(task.trigger, IntervalTrigger):
            steps = math.ceil((boundary - due).total_seconds() / trigger.interval.total_seconds())
            due += steps * trigger.interval
        else:
            due = trigger.get_next_fire_time(None, boundary)
    if due is None:
        next_due = None
    elif due > now:
        next_due = due
    else:
        next_due = trigger.get_next_fire_time(due, now)
    if due is not None and boundary <= due <= now:
        # Forbid overlapping recurring executions, as the old CronJob did.
        active = await queue.find_one(
            {
                "task_id": task_id,
                "kind": "scheduled",
                "$or": [
                    {"status": "claimed"},
                    {
                        "status": "pending",
                        "schedule_generation": {"$in": [0, None]}
                        if task.schedule_generation == 0
                        else task.schedule_generation,
                    },
                ],
            }
        )
        run_id = str(uuid5(NAMESPACE_URL, f"autonomous:{task_id}:{due.astimezone(timezone.utc).isoformat()}"))
        await queue.update_one(
            {"_id": run_id},
            {
                "$setOnInsert": {
                    "_id": run_id,
                    "one_off_run_id": run_id,
                    "task_id": task_id,
                    "owner_id": task.owner_id,
                    "owner_sub": task.owner_sub,
                    "kind": "scheduled",
                    "status": "skipped" if active else "pending",
                    "run_at": due,
                    "created_at": now,
                    "updated_at": now,
                    "task_version": task.version,
                    "task_revision": task.revision,
                    "schedule_generation": task.schedule_generation,
                    "trigger": task.trigger.model_dump(mode="json"),
                }
            },
            upsert=True,
        )
    # The durable queue is written first. A crash before this cursor advance
    # repeats the same upsert, rather than losing the accepted fire.
    await tasks.update_one(
        {"_id": task_id, "schedule_cursor": doc["schedule_cursor"]},
        {"$set": {"schedule_cursor.due_at": next_due}},
    )


async def dispatch_due_schedules() -> None:
    mongo = get_mongo_service()
    await mongo.reconcile_task_cleanup()
    tasks = mongo._tasks()
    now = datetime.now(timezone.utc)
    # Upgrade old Autonomous definitions once. Existing durable cursors are
    # retained, allowing missed fires within the task's grace window to resume.
    async for doc in tasks.find({"schedule_cursor": {"$exists": False}}):
        try:
            task = await mongo._doc_to_task(doc)
            if isinstance(task.trigger, (CronTrigger, IntervalTrigger)):
                validate_trigger_frequency(task.trigger, mongo.settings.minimum_schedule_interval_seconds)
            cursor = new_cursor(task, now)
        except ValueError:
            logger.exception("[%s] Invalid durable schedule", doc["_id"])
            continue
        await tasks.update_one(
            {"_id": task.id, "schedule_cursor": {"$exists": False}}, {"$set": {"schedule_cursor": cursor}}
        )
    async for doc in tasks.find({"enabled": True, "schedule_cursor.due_at": {"$lte": now}}, {"_id": 1}):
        await dispatch_due_schedule(doc["_id"])
