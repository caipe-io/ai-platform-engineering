"""Durable one-off requests, independent of a task's recurring trigger.

MongoDB owns admission and claiming. APScheduler only wakes the dispatcher;
restarts cannot silently discard a request that has not started executing.
"""

import asyncio
import logging
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, model_validator
from pymongo import ReturnDocument

from autonomous_agents.config import get_settings
from autonomous_agents.models import TaskDefinition, TaskStatus
from autonomous_agents.services.mongo import get_mongo_service
from autonomous_agents.services.task_lifecycle import get_task_store
from autonomous_agents.services.task_runner import execute_task

logger = logging.getLogger("autonomous_agents")


class DelayedRunCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    run_at: datetime | None = None
    delay_minutes: int | None = Field(default=None, ge=0)
    message_template: str | None = None
    reason: str | None = Field(default=None, max_length=200)
    metadata: dict[str, Any] = Field(default_factory=dict)
    retry_num: int | None = Field(default=None, ge=0)
    retry_limit: int | None = Field(default=None, ge=0)

    @model_validator(mode="after")
    def validate_time(self) -> "DelayedRunCreate":
        if (self.run_at is None) == (self.delay_minutes is None):
            raise ValueError("Pass exactly one of run_at or delay_minutes")
        if self.run_at is not None and self.run_at.tzinfo is None:
            raise ValueError("run_at must include a timezone")
        return self


def collection() -> Any:
    mongo = get_mongo_service()
    return mongo._require_primary()[mongo.settings.mongodb_delayed_runs_collection]


async def create_delayed_run(task: TaskDefinition, payload: DelayedRunCreate) -> dict[str, Any]:
    now = datetime.now(timezone.utc)
    run_id = str(uuid.uuid4())
    doc = {
        **payload.model_dump(exclude={"delay_minutes"}),
        "_id": run_id,
        "one_off_run_id": run_id,
        "task_id": task.id,
        "schedule_id": task.id,
        "owner_id": task.owner_id,
        "owner_sub": task.owner_sub,
        "run_at": payload.run_at or now + timedelta(minutes=payload.delay_minutes or 0),
        "status": "pending",
        "created_at": now,
        "updated_at": now,
    }
    await collection().insert_one(doc)
    doc.pop("_id")
    return doc


async def list_delayed_runs(task_id: str, statuses: list[str] | None = None) -> list[dict[str, Any]]:
    query: dict[str, Any] = {"task_id": task_id}
    query["kind"] = {"$ne": "scheduled"}
    if statuses:
        query["status"] = {"$in": statuses}
    return [doc async for doc in collection().find(query, {"_id": 0}).sort("run_at", -1)]


async def _execute_claimed(doc: dict[str, Any], task: TaskDefinition) -> None:
    run_id = doc["one_off_run_id"]
    retryable = False
    try:
        if doc.get("message_template") is not None:
            task = task.model_copy(update={"prompt": doc["message_template"]})
        result = await execute_task(
            task,
            context=None
            if doc.get("kind") == "scheduled"
            else {
                "one_off_run_id": run_id,
                "reason": doc.get("reason"),
                "metadata": doc.get("metadata", {}),
                "retry_num": doc.get("retry_num"),
                "retry_limit": doc.get("retry_limit"),
            },
            run_id=run_id,
        )
        status = "succeeded" if result.status == TaskStatus.SUCCESS else "failed"
        error = result.error
        retryable = result.retryable
    except Exception as exc:
        logger.exception("[%s] One-off execution failed", run_id)
        status, error = "failed", str(exc)
    now = datetime.now(timezone.utc)
    attempt = doc.get("dispatch_attempt", 0)
    update = {"status": status, "error": error, "completed_at": now, "updated_at": now}
    if retryable and attempt < task.retry_limit:
        update.update(
            {
                "status": "pending",
                "completed_at": None,
                "dispatch_attempt": attempt + 1,
                "run_at": now + timedelta(seconds=get_settings().schedule_retry_backoff_seconds * 2**attempt),
            }
        )
    await collection().update_one(
        {"_id": doc["_id"], "status": "claimed", "dispatch_token": doc.get("dispatch_token")},
        {"$set": update},
    )


async def _fail_interrupted_claim(run_id: str, token: str) -> None:
    # A claim may complete after its response is lost. Fence it while pending,
    # or match our token after claiming, never another dispatcher's claim.
    now = datetime.now(timezone.utc)
    await collection().update_one(
        {"_id": run_id, "$or": [
            {"status": "pending"}, {"status": "claimed", "dispatch_token": token},
        ]},
        {"$set": {
            "status": "failed",
            "error": "Dispatch interrupted; execution may have started. Review run history before retrying.",
            "updated_at": now,
            "completed_at": now,
        }},
    )


async def dispatch_due_runs() -> None:
    """Claim each due request once, including requests on paused recurring tasks."""
    now = datetime.now(timezone.utc)
    settings = get_settings()
    semaphore = asyncio.Semaphore(settings.schedule_dispatch_concurrency)

    async def dispatch(candidate: dict[str, Any]) -> None:
        async with semaphore:
            token = str(uuid.uuid4())
            claim_started = False
            try:
                task = await get_task_store().get(candidate["task_id"])
                if task is None or (
                    candidate.get("kind") == "scheduled"
                    and (not task.enabled or candidate.get("trigger") != task.trigger.model_dump(mode="json"))
                ):
                    await collection().update_one(
                        {"_id": candidate["_id"], "status": "pending"},
                        {"$set": {"status": "cancelled", "updated_at": now}},
                    )
                    return
                claim_started = True
                claimed = await collection().find_one_and_update(
                    {"_id": candidate["_id"], "status": "pending"},
                    {"$set": {"status": "claimed", "claimed_at": now, "updated_at": now, "dispatch_token": token}},
                    return_document=ReturnDocument.AFTER,
                )
                if claimed:
                    await _execute_claimed(claimed, task)
            except (Exception, asyncio.CancelledError) as exc:
                logger.exception("[%s] Dispatch interrupted", candidate["_id"])
                try:
                    if claim_started:
                        await _fail_interrupted_claim(candidate["_id"], token)
                except Exception:
                    logger.exception("[%s] Could not persist interrupted dispatch", candidate["_id"])
                if isinstance(exc, asyncio.CancelledError):
                    raise

    async with asyncio.TaskGroup() as group:
        async for candidate in (
            collection()
            .find({"status": "pending", "run_at": {"$lte": now}})
            .sort("run_at", 1)
            .limit(settings.schedule_dispatch_batch_size)
        ):
            group.create_task(dispatch(candidate))


async def recover_interrupted_runs() -> None:
    """Keep uncertain executions visible instead of replaying external effects."""
    await collection().update_many(
        {"status": "claimed"},
        {
            "$set": {
                "status": "failed",
                "error": "Execution interrupted by a service restart. Review run history before retrying.",
                "updated_at": datetime.now(timezone.utc),
            }
        },
    )
