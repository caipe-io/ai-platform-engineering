"""Scheduled slots survive admission interruptions and forbid overlap."""

import asyncio
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import pytest
from mongomock_motor import AsyncMongoMockClient
from pymongo.errors import AutoReconnect

from autonomous_agents.config import Settings
from autonomous_agents.models import CronTrigger, TaskDefinition, TaskRun, TaskStatus
from autonomous_agents.services import delayed_runs, durable_schedule
from autonomous_agents.services.mongo import MongoService, MongoTaskStoreAdapter


@pytest.fixture
async def service(monkeypatch: pytest.MonkeyPatch) -> MongoService:
    mongo = MongoService(Settings(mongodb_database="test"))
    mongo.connect_with_client(AsyncMongoMockClient(tz_aware=True), primary_db="test")
    monkeypatch.setattr(durable_schedule, "get_mongo_service", lambda: mongo)
    await mongo.create_task(
        TaskDefinition(
            id="task-example",
            name="Example",
            prompt="Read status",
            dynamic_agent_id="agent-example",
            owner_id="owner@example.com",
            owner_sub="owner-sub",
            trigger=CronTrigger(schedule="0 9 * * *"),
            misfire_grace_seconds=600,
        )
    )
    return mongo


async def set_due(mongo: MongoService, seconds_ago: int = 10) -> None:
    await mongo._tasks().update_one(
        {"_id": "task-example"},
        {
            "$set": {
                "schedule_cursor.due_at": datetime.now(timezone.utc) - timedelta(seconds=seconds_ago),
            }
        },
    )


async def test_overlapping_wakes_admit_one_slot(service: MongoService) -> None:
    await set_due(service)
    await asyncio.gather(*[durable_schedule.dispatch_due_schedule("task-example") for _ in range(4)])
    queue = service._require_primary().autonomous_delayed_runs
    assert await queue.count_documents({"kind": "scheduled"}) == 1
    assert (await queue.find_one({}))["status"] == "pending"


async def test_recovery_uses_saved_cursor_and_forbids_overlap(service: MongoService) -> None:
    await set_due(service)
    await durable_schedule.dispatch_due_schedules()
    await set_due(service, 1)
    await durable_schedule.dispatch_due_schedules()
    queue = service._require_primary().autonomous_delayed_runs
    assert await queue.count_documents({"status": "pending"}) == 1
    assert await queue.count_documents({"status": "skipped"}) == 1


@pytest.mark.parametrize("generation,previous_generation,status,expected", [
    (2, 0, "pending", "pending"),
    (2, 0, "claimed", "skipped"),
    (2, 2, "pending", "skipped"),
    (0, None, "pending", "skipped"),
])
async def test_overlap_ignores_only_obsolete_pending_generations(
    service, generation, previous_generation, status, expected,
):
    await service._tasks().update_one({"_id": "task-example"}, {"$set": {"schedule_generation": generation}})
    await set_due(service)
    queue = service._delayed_runs()
    previous = {"_id": "previous", "task_id": "task-example", "kind": "scheduled", "status": status}
    if previous_generation is not None:
        previous["schedule_generation"] = previous_generation
    await queue.insert_one(previous)
    await durable_schedule.dispatch_due_schedule("task-example")
    assert (await queue.find_one({"_id": {"$ne": "previous"}}))["status"] == expected


async def test_expired_misfire_advances_without_replaying(service: MongoService) -> None:
    await set_due(service, 601)
    await durable_schedule.dispatch_due_schedules()
    assert await service._require_primary().autonomous_delayed_runs.count_documents({}) == 0
    doc = await service._tasks().find_one({"_id": "task-example"})
    assert doc["schedule_cursor"]["due_at"] > datetime.now(timezone.utc)


async def test_pause_cancels_queued_recurring_fire_and_preserves_one_off(service: MongoService) -> None:
    await set_due(service)
    await durable_schedule.dispatch_due_schedules()
    queue = service._require_primary().autonomous_delayed_runs
    await queue.insert_one({"_id": "one-off", "task_id": "task-example", "status": "pending"})
    task = await service.get_task("task-example")
    await service.update_task(task.id, task.model_copy(update={"enabled": False}))
    assert (await queue.find_one({"kind": "scheduled"}))["status"] == "cancelled"
    assert (await queue.find_one({"_id": "one-off"}))["status"] == "pending"


@pytest.mark.parametrize("has_cursor", [True, False])
async def test_invalid_persisted_frequency_does_not_block_valid_admission(service, has_cursor):
    await set_due(service)
    invalid = await service._tasks().find_one({"_id": "task-example"})
    invalid.update(_id="invalid", trigger={"type": "cron", "schedule": "*/5 * * * *", "timezone": "UTC"})
    if not has_cursor:
        invalid.pop("schedule_cursor")
    await service._tasks().insert_one(invalid)
    await durable_schedule.dispatch_due_schedules()
    queue = service._require_primary().autonomous_delayed_runs
    assert await queue.count_documents({"task_id": "invalid"}) == 0
    assert await queue.count_documents({"task_id": "task-example", "status": "pending"}) == 1


@pytest.mark.parametrize("semantics", ["apscheduler", "unix"])
async def test_expired_cursor_keeps_a_later_eligible_occurrence(service, monkeypatch, semantics):
    now = datetime(2026, 12, 1, 3, 0, 30, tzinfo=timezone.utc)
    class FrozenDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            return now
    monkeypatch.setattr(durable_schedule, "datetime", FrozenDatetime)
    await service._tasks().update_one({"_id": "task-example"}, {"$set": {
        "trigger": {"type": "cron", "schedule": "0 * * * *", "timezone": "UTC", "semantics": semantics},
        "misfire_grace_seconds": 60,
        "schedule_cursor.due_at": now.replace(hour=0, second=0),
    }})
    await durable_schedule.dispatch_due_schedule("task-example")
    queued = await service._require_primary().autonomous_delayed_runs.find_one({})
    assert queued["run_at"] == now.replace(second=0)
    assert (await service._tasks().find_one({"_id": "task-example"}))["schedule_cursor"]["due_at"] == now.replace(hour=4, second=0)


async def test_pause_returns_committed_state_and_retries_cancellation(service, monkeypatch):
    await set_due(service)
    await durable_schedule.dispatch_due_schedules()
    queue = service._require_primary().autonomous_delayed_runs
    monkeypatch.setattr(service, "_delayed_runs", lambda: queue)
    cancel = queue.update_many
    monkeypatch.setattr(queue, "update_many", AsyncMock(side_effect=AutoReconnect("offline")))
    task = await service.get_task("task-example")
    saved = await service.update_task(task.id, task.model_copy(update={"enabled": False}))
    assert not saved.enabled
    assert (await service._tasks().find_one({"_id": task.id}))["schedule_cleanup_revision"] == saved.revision
    monkeypatch.setattr(queue, "update_many", cancel)
    await service.reconcile_task_cleanup()
    assert (await queue.find_one({}))["status"] == "cancelled"
    assert "schedule_cleanup_revision" not in await service._tasks().find_one({"_id": task.id})


@pytest.mark.parametrize("failure", ["cancel", "history"])
async def test_delete_is_hidden_and_cleanup_resumes_without_task_access(service, monkeypatch, failure):
    await set_due(service)
    await durable_schedule.dispatch_due_schedules()
    queue = service._require_primary().autonomous_delayed_runs
    monkeypatch.setattr(service, "_delayed_runs", lambda: queue)
    if failure == "cancel":
        target, method = queue, "update_many"
    else:
        target, method = service, "_purge_task_history"
    operation = getattr(target, method)
    monkeypatch.setattr(target, method, AsyncMock(side_effect=AutoReconnect("offline")))
    await service.delete_task("task-example")
    assert await service.get_task("task-example") is None
    assert not await service.list_tasks()
    assert not await service.list_tasks_by_owner("owner@example.com")
    assert (await service._tasks().find_one({"_id": "task-example"}))["deletion_pending"]
    monkeypatch.setattr(target, method, operation)
    await service.reconcile_task_cleanup()
    assert await service._tasks().find_one({"_id": "task-example"}) is None
    assert (await queue.find_one({}))["status"] == "cancelled"


async def test_paused_resumed_schedule_rejects_a_late_old_generation(service, monkeypatch):
    await set_due(service)
    queue = service._delayed_runs()
    monkeypatch.setattr(service, "_delayed_runs", lambda: queue)
    update = queue.update_one
    async def insert_after_resume(query, change, **kwargs):
        if "$setOnInsert" in change:
            task = await service.get_task("task-example")
            paused = await service.update_task(task.id, task.model_copy(update={"enabled": False}))
            resumed = await service.update_task(task.id, paused.model_copy(update={"enabled": True}))
            assert resumed.schedule_generation == task.schedule_generation + 2
        return await update(query, change, **kwargs)
    monkeypatch.setattr(queue, "update_one", insert_after_resume)
    await durable_schedule.dispatch_due_schedule("task-example")
    assert (await queue.find_one({}))["status"] == "pending"
    monkeypatch.setattr(delayed_runs, "get_mongo_service", lambda: service)
    monkeypatch.setattr(delayed_runs, "get_task_store", lambda: MongoTaskStoreAdapter(service))
    monkeypatch.setattr(delayed_runs, "_dispatcher", delayed_runs.DelayedRunDispatcher())
    execute = AsyncMock()
    monkeypatch.setattr(delayed_runs, "execute_task", execute)
    await delayed_runs.dispatch_due_runs()
    await asyncio.gather(*list(delayed_runs._dispatcher.running.values()))
    execute.assert_not_awaited()
    assert (await queue.find_one({}))["status"] == "cancelled"


async def test_prompt_edit_preserves_a_queued_occurrence(service, monkeypatch):
    await set_due(service)
    await durable_schedule.dispatch_due_schedule("task-example")
    task = await service.get_task("task-example")
    changed = await service.update_task(task.id, task.model_copy(update={"prompt": "New prompt"}))
    assert changed.schedule_generation == task.schedule_generation
    monkeypatch.setattr(delayed_runs, "get_mongo_service", lambda: service)
    monkeypatch.setattr(delayed_runs, "get_task_store", lambda: MongoTaskStoreAdapter(service))
    monkeypatch.setattr(delayed_runs, "_dispatcher", delayed_runs.DelayedRunDispatcher())
    execute = AsyncMock(return_value=TaskRun(
        run_id="run", task_id=task.id, task_name=task.name, status=TaskStatus.SUCCESS,
    ))
    monkeypatch.setattr(delayed_runs, "execute_task", execute)
    await delayed_runs.dispatch_due_runs()
    await asyncio.gather(*list(delayed_runs._dispatcher.running.values()))
    execute.assert_awaited_once()
    assert execute.call_args.args[0].prompt == "New prompt"
    assert (await service._delayed_runs().find_one({}))["status"] == "succeeded"
