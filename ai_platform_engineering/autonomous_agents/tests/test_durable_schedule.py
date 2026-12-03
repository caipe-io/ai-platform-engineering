"""Scheduled slots survive admission interruptions and forbid overlap."""

import asyncio
from datetime import datetime, timedelta, timezone

import pytest
from mongomock_motor import AsyncMongoMockClient

from autonomous_agents.config import Settings
from autonomous_agents.models import CronTrigger, TaskDefinition
from autonomous_agents.services import durable_schedule
from autonomous_agents.services.mongo import MongoService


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
