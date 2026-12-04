"""Admission limits count enabled definitions, independently of trigger/run state."""

import asyncio
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from mongomock_motor import AsyncMongoMockClient
from pymongo.errors import AutoReconnect

from autonomous_agents.config import Settings
from autonomous_agents.error_handlers import task_admission_error_handler
from autonomous_agents.models import CronTrigger, TaskDefinition
from autonomous_agents.routes import legacy_schedules, scheduling, tasks
from autonomous_agents.services.mongo import MongoService, MongoTaskStoreAdapter
from autonomous_agents.services.task_admission import TaskAdmissionError


def task(name: str, *, enabled: bool = True, owner: str = "owner@example.com") -> TaskDefinition:
    return TaskDefinition(
        id=name,
        name=name,
        prompt="Prepare a report",
        owner_id=owner,
        trigger=CronTrigger(schedule="0 9 * * *"),
        enabled=enabled,
    )


@pytest.fixture
def mongo() -> MongoService:
    service = MongoService(Settings(mongodb_database="test", max_active_tasks_per_owner=1))
    service.connect_with_client(AsyncMongoMockClient(), primary_db="test")
    return service


async def test_paused_tasks_do_not_count_and_other_owners_have_separate_budgets(mongo: MongoService) -> None:
    active = await mongo.create_task(task("active").model_copy(update={"last_run": {"status": "failed"}}))
    for i in range(5):
        await mongo.create_task(task(f"paused-{i}", enabled=False))
    await mongo.create_task(task("other", owner="other@example.com"))
    with pytest.raises(TaskAdmissionError, match=r"limit \(1\)"):
        await mongo.create_task(task("excess"))
    paused = await mongo.get_task("paused-0")
    with pytest.raises(TaskAdmissionError):
        await mongo.update_task(paused.id, paused.model_copy(update={"enabled": True}))
    await mongo.update_task(active.id, active.model_copy(update={"prompt": "Updated report"}))
    active = await mongo.get_task(active.id)
    await mongo.update_task(active.id, active.model_copy(update={"enabled": False}))
    resumed = await mongo.update_task(paused.id, paused.model_copy(update={"enabled": True}))
    assert resumed.enabled
    await mongo.delete_task(resumed.id)
    assert (await mongo.create_task(task("replacement"))).enabled


async def test_concurrent_workers_cannot_admit_two_tasks_to_the_last_slot(
    mongo: MongoService, monkeypatch: pytest.MonkeyPatch
) -> None:
    other = MongoService(mongo.settings)
    other.connect_with_client(mongo._client, primary_db="test")
    entered, finish = asyncio.Event(), asyncio.Event()
    collection = mongo._tasks()
    monkeypatch.setattr(mongo, "_tasks", lambda: collection)
    insert = collection.insert_one

    async def blocked_insert(doc: dict):
        if doc["_id"] == "first":
            entered.set()
            await finish.wait()
        return await insert(doc)

    monkeypatch.setattr(collection, "insert_one", blocked_insert)
    first = asyncio.create_task(mongo.create_task(task("first")))
    try:
        await asyncio.wait_for(entered.wait(), timeout=2)
        with pytest.raises(TaskAdmissionError) as busy:
            await other.create_task(task("second"))
        assert busy.value.status_code == 409
    finally:
        finish.set()
        await first
    with pytest.raises(TaskAdmissionError) as full:
        await other.create_task(task("second"))
    assert full.value.status_code == 429
    assert await collection.count_documents({"enabled": True}) == 1


async def test_uncertain_write_retains_lock_instead_of_admitting_a_late_second_write(
    mongo: MongoService, monkeypatch: pytest.MonkeyPatch
) -> None:
    collection = mongo._tasks()
    monkeypatch.setattr(mongo, "_tasks", lambda: collection)
    monkeypatch.setattr(collection, "insert_one", AsyncMock(side_effect=AutoReconnect("unknown outcome")))
    with pytest.raises(AutoReconnect):
        await mongo.create_task(task("uncertain"))
    assert await mongo._require_primary().autonomous_task_admission_locks.count_documents({}) == 1
    with pytest.raises(TaskAdmissionError) as busy:
        await mongo.create_task(task("second"))
    assert busy.value.status_code == 409


def test_active_limit_must_be_positive() -> None:
    with pytest.raises(ValueError):
        Settings(max_active_tasks_per_owner=0)


@pytest.mark.parametrize(
    "path,payload",
    [
        (
            "/tasks",
            {
                "name": "New report",
                "dynamic_agent_id": "example-agent",
                "prompt": "Report",
                "trigger": {"type": "cron", "schedule": "0 9 * * *"},
            },
        ),
        (
            "/schedules",
            {
                "agent_id": "example-agent",
                "title": "New report",
                "message_template": "Report",
                "cron": "0 9 * * *",
                "tz": "UTC",
            },
        ),
    ],
)
async def test_native_and_compatibility_api_share_admission(
    mongo: MongoService, monkeypatch: pytest.MonkeyPatch, path: str, payload: dict
) -> None:
    await mongo.create_task(task("active"))
    paused = task("paused", enabled=False).model_copy(
        update={"versions": [{"version": 1, "definition": {"enabled": True}}]}
    )
    await mongo.create_task(paused)
    monkeypatch.setattr(tasks, "get_task_store", lambda: MongoTaskStoreAdapter(mongo))
    monkeypatch.setattr(scheduling, "get_task_store", lambda: MongoTaskStoreAdapter(mongo))
    monkeypatch.setattr(tasks, "validate_task_for_runtime", lambda _: None)
    app = FastAPI()
    app.add_exception_handler(TaskAdmissionError, task_admission_error_handler)
    for router in [tasks.router, legacy_schedules.router, scheduling.router]:
        app.include_router(router)
    async with AsyncClient(
        transport=ASGITransport(app=app),
        base_url="http://example.test",
        headers={"X-Authenticated-User-Email": "owner@example.com"},
    ) as client:
        response = await client.post(path, json=payload)
        assert response.status_code == 429
        assert "Enabled turned off" in response.json()["detail"]
        response = await client.put(
            "/tasks/paused", json=paused.model_copy(update={"enabled": True}).model_dump(mode="json")
        )
        assert response.status_code == 429
        response = await client.post("/tasks/paused/restore/1")
        assert response.status_code == 429
    assert not (await mongo.get_task("paused")).enabled
    assert len(await mongo.list_tasks()) == 2


async def test_legacy_task_without_enabled_field_uses_the_enabled_default(mongo: MongoService) -> None:
    await mongo.create_task(task("legacy"))
    await mongo._tasks().update_one({"_id": "legacy"}, {"$unset": {"enabled": ""}})
    assert (await mongo.get_task("legacy")).enabled
    with pytest.raises(TaskAdmissionError):
        await mongo.create_task(task("excess"))
