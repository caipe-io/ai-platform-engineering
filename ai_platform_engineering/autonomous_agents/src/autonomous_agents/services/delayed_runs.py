"""Durable one-off requests, independent of a task's recurring trigger.

MongoDB owns admission and claiming. APScheduler only wakes the dispatcher;
restarts cannot silently discard a request that has not started executing.
"""

import asyncio
import hashlib
import json
import logging
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, model_validator
from pymongo import ReturnDocument
from pymongo.errors import DuplicateKeyError, PyMongoError

from autonomous_agents.config import get_settings
from autonomous_agents.models import TaskDefinition, TaskStatus
from autonomous_agents.services.mongo import get_mongo_service
from autonomous_agents.services.task_lifecycle import get_task_store
from autonomous_agents.services.task_runner import execute_task

logger = logging.getLogger("autonomous_agents")


class DelayedRunCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    request_id: uuid.UUID
    run_at: datetime | None = None
    delay_minutes: int | None = Field(default=None, ge=0)
    message_template: str | None = None
    reason: str | None = Field(default=None, max_length=200)
    metadata: dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def validate_time(self) -> "DelayedRunCreate":
        if (self.run_at is None) == (self.delay_minutes is None):
            raise ValueError("Pass exactly one of run_at or delay_minutes")
        if self.run_at is not None and self.run_at.tzinfo is None:
            raise ValueError("run_at must include a timezone")
        return self


def collection() -> Any:
    mongo = get_mongo_service()
    return mongo._delayed_runs()


class DelayedRunConflictError(ValueError):
    """An idempotency key was reused for a different request."""


async def create_delayed_run(task: TaskDefinition, payload: DelayedRunCreate) -> dict[str, Any]:
    now = datetime.now(timezone.utc)
    run_id = str(uuid.uuid5(uuid.NAMESPACE_URL, f"autonomous-one-off:{task.owner_id}:{task.id}:{payload.request_id}"))
    fingerprint = hashlib.sha256(json.dumps(payload.model_dump(mode="json", exclude={"request_id"}), sort_keys=True).encode()).hexdigest()
    doc = {
        **payload.model_dump(exclude={"delay_minutes", "request_id"}),
        "request_id": str(payload.request_id),
        "request_fingerprint": fingerprint,
        "_id": run_id,
        "one_off_run_id": run_id,
        "task_id": task.id,
        "owner_id": task.owner_id,
        "owner_sub": task.owner_sub,
        "run_at": payload.run_at or now + timedelta(minutes=payload.delay_minutes or 0),
        "status": "pending",
        "created_at": now,
        "updated_at": now,
    }
    try:
        await collection().update_one({"_id": run_id}, {"$setOnInsert": doc}, upsert=True)
    except DuplicateKeyError:
        # A concurrent upsert may win. Read only the same owned task's key.
        pass
    saved = await collection().find_one({"_id": run_id, "task_id": task.id, "owner_id": task.owner_id})
    if saved is None or saved.get("request_fingerprint") != fingerprint:
        raise DelayedRunConflictError("request_id was already used for a different one-off request")
    saved.pop("_id")
    saved.pop("request_fingerprint", None)
    return saved


async def list_delayed_runs(task_id: str, statuses: list[str] | None = None) -> list[dict[str, Any]]:
    query: dict[str, Any] = {"task_id": task_id}
    query["kind"] = {"$ne": "scheduled"}
    if statuses:
        query["status"] = {"$in": statuses}
    return [doc async for doc in collection().find(query, {"_id": 0, "request_fingerprint": 0}).sort("run_at", -1)]


async def _execute_claimed(doc: dict[str, Any], task: TaskDefinition) -> dict[str, Any]:
    run_id = doc["one_off_run_id"]
    retryable = False
    try:
        result = await execute_task(
            task,
            context=None
            if doc.get("kind") == "scheduled"
            else {
                "one_off_run_id": run_id,
                "reason": doc.get("reason"),
                "metadata": doc.get("metadata", {}),
            },
            run_id=run_id,
            prompt_override=doc.get("message_template"),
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
    return update


def _current_schedule_matches(doc: dict[str, Any], task: TaskDefinition | None) -> bool:
    return task is not None and (
        doc.get("kind") != "scheduled"
        or (task.enabled and doc.get("trigger") == task.trigger.model_dump(mode="json")
            and doc.get("schedule_generation", 0) == task.schedule_generation)
    )


class DelayedRunDispatcher:
    """Own execution slots across polling ticks and retry writes, never effects."""

    def __init__(self) -> None:
        self.closing = False
        self.running: dict[str, asyncio.Task[None]] = {}
        self.pending_updates: dict[str, tuple[dict[str, Any], dict[str, Any]]] = {}

    async def persist(self, run_id: str) -> None:
        pending = self.pending_updates.get(run_id)
        if pending is None:
            return
        query, update = pending
        try:
            await collection().update_one(query, {"$set": update})
        except PyMongoError:
            logger.exception("[%s] Dispatch state write deferred until the next poll", run_id)
        else:
            if self.pending_updates.get(run_id) is pending:
                self.pending_updates.pop(run_id, None)

    async def fail_interrupted(self, run_id: str, token: str) -> None:
        # A claim response can be lost. Fence a still-pending record or our
        # token, without modifying an execution claimed by another worker.
        now = datetime.now(timezone.utc)
        self.pending_updates[run_id] = (
            {"_id": run_id, "$or": [
                {"status": "pending"}, {"status": "claimed", "dispatch_token": token},
            ]},
            {"status": "failed", "completed_at": now, "updated_at": now,
             "error": "Dispatch interrupted; execution may have started. Review run history before retrying."},
        )
        await self.persist(run_id)

    async def dispatch(self, candidate: dict[str, Any]) -> None:
        run_id = candidate["_id"]
        token = str(uuid.uuid4())
        claim_started = False
        try:
            task = await get_task_store().get(candidate["task_id"])
            now = datetime.now(timezone.utc)
            if not _current_schedule_matches(candidate, task):
                await collection().update_one(
                    {"_id": run_id, "status": "pending"},
                    {"$set": {"status": "cancelled", "updated_at": now}},
                )
                return
            claim_started = True
            claimed = await collection().find_one_and_update(
                {"_id": run_id, "status": "pending"},
                {"$set": {"status": "claimed", "claimed_at": now, "updated_at": now, "dispatch_token": token}},
                return_document=ReturnDocument.AFTER,
            )
            if claimed:
                # A pause or trigger edit may commit while the claim is in
                # flight, including when its pending-row cleanup is deferred.
                if claimed.get("kind") == "scheduled":
                    task = await get_task_store().get(claimed["task_id"])
                if _current_schedule_matches(claimed, task):
                    assert task is not None
                    update = await _execute_claimed(claimed, task)
                else:
                    update = {"status": "cancelled", "updated_at": datetime.now(timezone.utc)}
                self.pending_updates[run_id] = (
                    {"_id": run_id, "status": "claimed", "dispatch_token": token}, update,
                )
                await self.persist(run_id)
        except (Exception, asyncio.CancelledError) as exc:
            logger.exception("[%s] Dispatch interrupted", run_id)
            if claim_started and run_id not in self.pending_updates:
                await self.fail_interrupted(run_id, token)
            if isinstance(exc, asyncio.CancelledError):
                raise
        finally:
            self.running.pop(run_id, None)

    async def poll(self) -> None:
        if self.closing:
            return
        for run_id in list(self.pending_updates):
            await self.persist(run_id)
        settings = get_settings()
        available = settings.schedule_dispatch_concurrency - len(self.running)
        if available <= 0:
            return
        now = datetime.now(timezone.utc)
        async for candidate in (
            collection().find({"status": "pending", "run_at": {"$lte": now}})
            .sort("run_at", 1).limit(settings.schedule_dispatch_batch_size)
        ):
            run_id = candidate["_id"]
            if run_id in self.running or run_id in self.pending_updates:
                continue
            if self.closing:
                return
            if len(self.running) >= settings.schedule_dispatch_concurrency:
                break
            self.running[run_id] = asyncio.create_task(self.dispatch(candidate))

    async def close(self) -> None:
        self.closing = True
        workers = list(self.running.values())
        for worker in workers:
            worker.cancel()
        await asyncio.gather(*workers, return_exceptions=True)
        for run_id in list(self.pending_updates):
            await self.persist(run_id)


_dispatcher = DelayedRunDispatcher()


async def dispatch_due_runs() -> None:
    """Poll without waiting for executions, retaining the service concurrency cap."""
    await _dispatcher.poll()


async def shutdown_dispatcher() -> None:
    await _dispatcher.close()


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
