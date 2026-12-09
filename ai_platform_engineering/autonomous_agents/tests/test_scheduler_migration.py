"""Cutover preserves cron semantics, ownership, history and one-off admission."""

import asyncio
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import pytest
from mongomock_motor import AsyncMongoMockClient
from pymongo.errors import AutoReconnect
from starlette.requests import Request

from autonomous_agents.config import Settings
from autonomous_agents.models import CronTrigger, TaskDefinition
from autonomous_agents.routes import scheduling as scheduling_routes
from autonomous_agents.routes import tasks
from autonomous_agents.services import delayed_runs, scheduler_migration
from autonomous_agents.services.mongo import MongoService, MongoTaskStoreAdapter

NOW = datetime(2026, 11, 30, 12, tzinfo=timezone.utc)


@pytest.fixture
def mongo(monkeypatch: pytest.MonkeyPatch) -> MongoService:
    service = MongoService(Settings(mongodb_database="test"))
    service.connect_with_client(AsyncMongoMockClient(tz_aware=True), primary_db="test")
    monkeypatch.setattr(delayed_runs, "get_mongo_service", lambda: service)
    monkeypatch.setattr(delayed_runs, "get_task_store", lambda: MongoTaskStoreAdapter(service))
    return service


def source(schedule_id: str = "sched_example") -> dict:
    return {
        "schedule_id": schedule_id,
        "title": "Weekly report",
        "owner_sub": "owner-sub",
        "owner_user_id": "owner@example.com",
        "agent_id": "agent-example",
        "cron": "0 9 * * 0",
        "tz": "Europe/London",
        "enabled": False,
        "message_template": "Summarise changes",
        "attributes": {"project": "example"},
        "edit_agent_id": "agent-editor",
        "created_at": NOW,
        "updated_at": NOW,
        "last_run": {"ts": NOW, "status": "ok"},
        "version": 2,
        "versions": [
            {
                "version": 1,
                "superseded_at": NOW,
                "agent_id": "agent-example",
                "message_template": "Previous prompt",
                "cron": "0 8 * * 0",
                "tz": "UTC",
            }
        ],
    }


async def test_idempotent_migration_preserves_data_and_does_not_resurrect(mongo: MongoService) -> None:
    db = mongo._require_primary()
    await db.schedules.insert_one(source())
    await db.schedule_one_off_runs.insert_one(
        {
            "one_off_run_id": "oneoff_example",
            "schedule_id": "sched_example",
            "run_at": NOW,
            "owner_user_id": "owner@example.com",
            "status": "pending",
            "retry_num": 2,
        }
    )
    assert await scheduler_migration.migrate_schedules(mongo) == 1
    task = await mongo.get_task("sched_example")
    assert task is not None and not task.enabled
    assert task.owner_sub == "owner-sub" and task.owner_id == "owner@example.com"
    assert task.trigger.semantics == "unix"
    assert task.attributes == {"project": "example"}
    assert task.edit_agent_id == "agent-editor"
    assert task.versions[0]["definition"]["prompt"] == "Previous prompt"
    assert task.migration["last_run"]["status"] == "ok"
    assert len(await delayed_runs.list_delayed_runs(task.id)) == 1
    changed = await mongo.update_task(task.id, task.model_copy(update={"prompt": "Updated"}))
    assert changed.version == 3
    assert await scheduler_migration.migrate_schedules(mongo) == 0
    assert (await mongo.get_task(task.id)).prompt == "Updated"
    await mongo.delete_task(task.id)
    assert await scheduler_migration.migrate_schedules(mongo) == 0
    assert await mongo.get_task(task.id) is None
    assert (await delayed_runs.list_delayed_runs(task.id))[0]["status"] == "failed"


async def test_legacy_owner_resolves_verified_mapping_and_dry_run_is_read_only(mongo: MongoService) -> None:
    db = mongo._require_primary()
    doc = source()
    doc.pop("owner_sub")
    await db.schedules.insert_one(doc)
    await db.users.insert_one({"email": doc["owner_user_id"], "metadata": {"keycloak_sub": "verified-owner"}})
    assert await scheduler_migration.migrate_schedules(mongo, dry_run=True) == 1
    assert await db.autonomous_tasks.count_documents({}) == 0
    assert await scheduler_migration.migrate_schedules(mongo) == 1
    assert (await mongo.get_task(doc["schedule_id"])).owner_sub == "verified-owner"
    assert (await db.autonomous_migrations.find_one({"_id": "verified-owner"}))["task_ids"] == [doc["schedule_id"]]


async def test_ambiguous_verified_subjects_block_migration(mongo: MongoService) -> None:
    db = mongo._require_primary()
    doc = source()
    doc.pop("owner_sub")
    await db.schedules.insert_one(doc)
    await db.users.insert_many(
        [
            {"email": doc["owner_user_id"], "keycloak_sub": "primary-subject"},
            {"email": doc["owner_user_id"], "keycloak_sub": "secondary-subject"},
        ]
    )
    with pytest.raises(ValueError, match="verified owner"):
        await scheduler_migration.migrate_schedules(mongo)
    assert await db.autonomous_tasks.count_documents({}) == 0


@pytest.mark.parametrize("agent_name, expected", [("Report agent", "Report agent"), (None, "agent-example")])
async def test_untitled_jobs_preserve_the_legacy_agent_name_fallback(mongo: MongoService, agent_name, expected) -> None:
    db = mongo._require_primary()
    schedule = source()
    schedule.pop("title")
    await db.schedules.insert_one(schedule)
    if agent_name:
        await db.dynamic_agents.insert_one({"_id": schedule["agent_id"], "name": agent_name})
    assert await scheduler_migration.migrate_schedules(mongo) == 1
    task = await mongo.get_task(schedule["schedule_id"])
    assert task.name == expected
    assert task.versions[0]["definition"]["name"] == expected


@pytest.mark.parametrize("failure", ["owner", "collision"])
async def test_preflight_failure_writes_nothing(mongo: MongoService, failure: str) -> None:
    db = mongo._require_primary()
    first, second = source(), source("sched_secondary")
    if failure == "owner":
        second.pop("owner_sub")
    if failure == "collision":
        await mongo.create_task(
            TaskDefinition(
                id=first["schedule_id"], name="Unrelated", prompt="hello", trigger=CronTrigger(schedule="0 9 * * *")
            )
        )
    await db.schedules.insert_many([first, second])
    with pytest.raises(ValueError):
        await scheduler_migration.migrate_schedules(mongo)
    assert await db.schedules.count_documents({"execution_backend": "autonomous"}) == 0
    assert await db.autonomous_tasks.count_documents({"migration.source": "scheduler"}) == 0


async def test_migration_notice_is_owner_scoped_after_migration_switch_is_disabled(
    mongo: MongoService, monkeypatch: pytest.MonkeyPatch
) -> None:
    await mongo._require_primary().autonomous_migrations.insert_many([
        {"_id": "primary-owner", "task_ids": ["first", "second"]},
        {"_id": "other-owner", "task_ids": ["private"]},
    ])
    monkeypatch.setattr(tasks, "get_mongo_service", lambda: mongo)
    monkeypatch.setattr(tasks, "get_settings", lambda: Settings(scheduler_migration_enabled=False))
    request = Request({"type": "http", "headers": [(b"x-authenticated-user-sub", b"primary-owner")]})
    assert (await tasks.get_public_settings(request))["migrated_schedule_count"] == 2
    request = Request({"type": "http", "headers": [(b"x-authenticated-user-sub", b"unknown-owner")]})
    assert (await tasks.get_public_settings(request))["migrated_schedule_count"] == 0


@pytest.mark.parametrize("status", ["pending", "claimed", "fired"])
async def test_cutover_does_not_replay_due_or_uncertain_requests(mongo, status):
    db = mongo._require_primary()
    await db.schedules.insert_one(source())
    await db.schedule_one_off_runs.insert_many([
        {"one_off_run_id": "boundary", "schedule_id": "sched_example", "run_at": NOW, "status": status},
        {"one_off_run_id": "future", "schedule_id": "sched_example", "run_at": datetime(2099, 1, 1, tzinfo=timezone.utc), "status": "pending"},
    ])
    assert await scheduler_migration.migrate_schedules(mongo) == 1
    boundary = await db.autonomous_delayed_runs.find_one({"_id": "boundary"})
    assert boundary["status"] == "failed" and boundary["migration_status"] == status
    assert (await db.autonomous_delayed_runs.find_one({"_id": "future"}))["status"] == "pending"


@pytest.mark.parametrize("delete_during_interruption", [False, True])
async def test_copy_resumes_after_source_fenced(mongo, monkeypatch, delete_during_interruption):
    db = mongo._require_primary()
    await db.schedules.insert_one(source())
    await db.schedule_one_off_runs.insert_one({"one_off_run_id": "future", "schedule_id": "sched_example", "run_at": datetime(2099, 1, 1, tzinfo=timezone.utc), "status": "pending"})
    collection = db.autonomous_delayed_runs
    class CopyDatabase:
        def __getitem__(self, name):
            return collection if name == mongo.settings.mongodb_delayed_runs_collection else db[name]

        def __getattr__(self, name):
            return getattr(db, name)

    monkeypatch.setattr(mongo, "_require_primary", lambda: CopyDatabase())
    update = collection.update_one
    monkeypatch.setattr(collection, "update_one", AsyncMock(side_effect=RuntimeError("interrupted copy")))
    with pytest.raises(RuntimeError, match="interrupted copy"):
        await scheduler_migration.migrate_schedules(mongo)
    fenced = await db.schedules.find_one({})
    assert fenced["execution_backend"] == "autonomous" and fenced["autonomous_migration_pending"]
    monkeypatch.setattr(collection, "update_one", update)
    if delete_during_interruption:
        await mongo.delete_task("sched_example")
        assert (await db.schedules.find_one({}))["autonomous_task_deleted_at"]
        assert await scheduler_migration.migrate_schedules(mongo, dry_run=True) == 0
        assert await scheduler_migration.migrate_schedules(mongo) == 0
        assert await mongo.get_task("sched_example") is None
        assert await collection.count_documents({}) == 0
        return
    assert await scheduler_migration.migrate_schedules(mongo) == 0
    assert await collection.count_documents({}) == 1
    assert "autonomous_migration_pending" not in await db.schedules.find_one({})
    await mongo.delete_task("sched_example")
    assert await scheduler_migration.migrate_schedules(mongo) == 0
    assert await mongo.get_task("sched_example") is None


async def test_cutover_cursor_is_strictly_after_exact_cron_boundary(mongo, monkeypatch):
    boundary = NOW.replace(hour=9)
    class FrozenDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            return boundary
    monkeypatch.setattr(scheduler_migration, "datetime", FrozenDatetime)
    doc = source()
    doc.update(enabled=True, cron="0 9 * * *")
    await mongo._require_primary().schedules.insert_one(doc)
    await scheduler_migration.migrate_schedules(mongo)
    saved = await mongo._tasks().find_one({"_id": doc["schedule_id"]})
    assert saved["schedule_cursor"]["due_at"] == boundary + timedelta(days=1)


async def test_deleted_import_does_not_return_after_creation_interruption(mongo, monkeypatch):
    db = mongo._require_primary()
    await db.schedules.insert_one({**source(), "enabled": True})
    create = mongo.create_task

    async def create_then_delete(task, **kwargs):
        await create(task, **kwargs)
        await mongo.delete_task(task.id)
        raise RuntimeError("import interrupted after creation")

    monkeypatch.setattr(mongo, "create_task", create_then_delete)
    with pytest.raises(RuntimeError, match="after creation"):
        await scheduler_migration.migrate_schedules(mongo)
    monkeypatch.setattr(mongo, "create_task", create)
    receipt = await db.schedules.find_one({})
    assert receipt["execution_backend"] == "autonomous" and receipt["autonomous_task_deleted_at"]
    assert await scheduler_migration.migrate_schedules(mongo) == 0
    assert await mongo.get_task("sched_example") is None


async def test_failed_deletion_receipt_keeps_retryable_native_tombstone(mongo, monkeypatch):
    db = mongo._require_primary()
    await db.schedules.insert_one(source())
    await scheduler_migration.migrate_schedules(mongo)
    collection = db.schedules

    class DeletionDatabase:
        def __getitem__(self, name):
            return collection if name == mongo.settings.scheduler_schedules_collection else db[name]

    monkeypatch.setattr(mongo, "_require_primary", lambda: DeletionDatabase())
    monkeypatch.setattr(collection, "update_one", AsyncMock(side_effect=AutoReconnect("receipt unavailable")))
    await mongo.delete_task("sched_example")
    assert await mongo.get_task("sched_example") is None
    assert (await mongo._tasks().find_one({"_id": "sched_example"}))["deletion_pending"]
    monkeypatch.undo()
    await mongo.reconcile_task_cleanup()
    assert await mongo._tasks().find_one({"_id": "sched_example"}) is None
    assert (await db.schedules.find_one({}))["autonomous_task_deleted_at"]


async def test_concurrent_delete_between_retry_check_and_insert_is_not_resurrected(mongo, monkeypatch):
    db = mongo._require_primary()
    doc = {**source(), "enabled": True, "execution_backend": "autonomous",
           "autonomous_task_id": "sched_example", "autonomous_migration_pending": True}
    await db.schedules.insert_one(doc)
    await mongo.create_task(scheduler_migration.convert_schedule(doc))
    reached_insert = asyncio.Event()
    deleted = asyncio.Event()
    create = mongo.create_task

    async def delayed_create(task, **kwargs):
        reached_insert.set()
        await deleted.wait()
        return await create(task, **kwargs)

    monkeypatch.setattr(mongo, "create_task", delayed_create)
    applying = asyncio.create_task(scheduler_migration.migrate_schedules(mongo))
    await asyncio.wait_for(reached_insert.wait(), timeout=2)
    await mongo.delete_task("sched_example")
    receipt = await db.schedules.find_one({"schedule_id": "sched_example"})
    deleted.set()
    assert await applying == 0
    assert await mongo.get_task("sched_example") is None
    assert await db.autonomous_delayed_runs.count_documents({}) == 0
    assert await db.schedules.find_one({"schedule_id": "sched_example"}) == receipt
    assert await scheduler_migration.migrate_schedules(mongo) == 0


@pytest.mark.parametrize("cleanup_unavailable", [False, True])
async def test_startup_recovers_insert_crash_after_concurrent_delete(mongo, monkeypatch, cleanup_unavailable):
    db = mongo._require_primary()
    doc = {**source(), "enabled": True, "execution_backend": "autonomous",
           "autonomous_task_id": "sched_example", "autonomous_migration_pending": True}
    await db.schedules.insert_one(doc)
    await mongo.create_task(scheduler_migration.convert_schedule(doc))
    create = mongo.create_task

    async def insert_after_delete_then_crash(task, **kwargs):
        await mongo.delete_task(task.id)
        await create(task, **kwargs)
        raise RuntimeError("process died before post-create deletion check")

    monkeypatch.setattr(mongo, "create_task", insert_after_delete_then_crash)
    with pytest.raises(RuntimeError, match="process died"):
        await scheduler_migration.migrate_schedules(mongo)
    monkeypatch.setattr(mongo, "create_task", create)
    assert (await mongo.get_task(doc["schedule_id"])).enabled
    receipt = await db.schedules.find_one({"schedule_id": doc["schedule_id"]})
    assert receipt["autonomous_task_deleted_at"]
    assert await scheduler_migration.migrate_schedules(mongo, dry_run=True) == 0
    assert (await mongo.get_task(doc["schedule_id"])).enabled

    # A source tombstone with a reused ID must not delete an unrelated native task.
    await db.schedules.insert_one({**source("native-kept"), "autonomous_task_deleted_at": NOW})
    await mongo.create_task(TaskDefinition(id="native-kept", name="Native", prompt="Keep me",
                                         trigger=CronTrigger(schedule="0 9 * * *")))
    purge = mongo._purge_task_history
    if cleanup_unavailable:
        monkeypatch.setattr(mongo, "_purge_task_history", AsyncMock(side_effect=AutoReconnect("cleanup unavailable")))
    assert await scheduler_migration.migrate_schedules(mongo) == 0
    assert await mongo.get_task(doc["schedule_id"]) is None
    assert [task.id for task in await mongo.list_tasks()] == ["native-kept"]
    if cleanup_unavailable:
        pending = await mongo._tasks().find_one({"_id": doc["schedule_id"]})
        assert pending["deletion_pending"] and not pending["enabled"]
        monkeypatch.setattr(mongo, "_purge_task_history", purge)
        assert await scheduler_migration.migrate_schedules(mongo) == 0
    assert await mongo._tasks().find_one({"_id": doc["schedule_id"]}) is None
    assert await db.schedules.find_one({"schedule_id": doc["schedule_id"]}) == receipt


async def test_source_and_requests_are_fenced_before_native_creation(mongo, monkeypatch):
    db = mongo._require_primary()
    await db.schedules.insert_one(source())
    await db.schedule_one_off_runs.insert_one({"one_off_run_id": "future", "schedule_id": "sched_example", "run_at": datetime(2099, 1, 1, tzinfo=timezone.utc), "status": "pending", "retry_num": 2, "retry_limit": 4})
    create = mongo.create_task

    async def check_fence(task, **kwargs):
        assert (await db.schedules.find_one({}))["execution_backend"] == "autonomous"
        assert (await db.schedule_one_off_runs.find_one({}))["execution_backend"] == "autonomous"
        return await create(task, **kwargs)

    monkeypatch.setattr(mongo, "create_task", check_fence)
    assert await scheduler_migration.migrate_schedules(mongo) == 1
    copied = await db.autonomous_delayed_runs.find_one({"_id": "future"})
    assert copied["metadata"] == {"retry_num": 2, "retry_limit": 4}


async def test_completed_receipts_backfill_only_source_fences_and_history_labels(mongo):
    db = mongo._require_primary()
    await db.schedules.insert_one(source())
    await scheduler_migration.migrate_schedules(mongo)
    task = await mongo.get_task("sched_example")
    await mongo.update_task(task.id, task.model_copy(update={"prompt": "Keep my later edit"}))
    before = await mongo._tasks().find_one({"_id": task.id})
    await db.schedule_one_off_runs.insert_one({"one_off_run_id": "old", "schedule_id": task.id, "status": "succeeded"})
    assert await scheduler_migration.migrate_schedules(mongo) == 0
    assert (await db.schedule_one_off_runs.find_one({}))["execution_backend"] == "autonomous"
    assert await mongo._tasks().find_one({"_id": task.id}) == before
    await mongo._tasks().update_one({"_id": task.id}, {"$set": {"versions.0.changed_fields": ["cron", "tz", "message_template"]}})
    await scheduler_migration.migrate_schedules(mongo)
    saved = await mongo.get_task(task.id)
    assert saved.versions[0]["changed_fields"] == ["prompt", "trigger"]
    assert saved.prompt == "Keep my later edit" and saved.version == task.version + 1


async def test_one_off_collision_is_rejected_before_source_writes(mongo):
    db = mongo._require_primary()
    await db.schedules.insert_one(source())
    await db.schedule_one_off_runs.insert_one({"one_off_run_id": "collision", "schedule_id": "sched_example"})
    await db.autonomous_delayed_runs.insert_one({"_id": "collision", "task_id": "another-task", "owner_id": "another@example.com"})
    with pytest.raises(ValueError, match="one-off ID collision"):
        await scheduler_migration.migrate_schedules(mongo)
    assert "execution_backend" not in await db.schedules.find_one({})
    assert await mongo._tasks().count_documents({}) == 0


async def test_scheduled_chat_history_keeps_conversation_ownership_and_deletion_filters(mongo, monkeypatch):
    db = mongo._require_primary()
    await db.schedules.insert_one(source())
    await scheduler_migration.migrate_schedules(mongo)
    await mongo._conversations().insert_many([
        {"_id": "owned", "owner_id": "owner@example.com", "metadata": {"schedule_id": "sched_example"}, "title": "Previous report", "created_at": NOW},
        {"_id": "private", "owner_id": "other@example.com", "metadata": {"schedule_id": "sched_example"}, "created_at": NOW},
        {"_id": "deleted", "owner_id": "owner@example.com", "metadata": {"schedule_id": "sched_example"}, "deleted_at": NOW, "created_at": NOW},
        {"_id": "other-task", "owner_id": "owner@example.com", "metadata": {"schedule_id": "another"}, "created_at": NOW},
    ])
    monkeypatch.setattr(scheduling_routes, "get_mongo_service", lambda: mongo)
    monkeypatch.setattr(scheduling_routes, "get_task_store", lambda: MongoTaskStoreAdapter(mongo))
    request = Request({"type": "http", "headers": [(b"x-authenticated-user-email", b"owner@example.com")]})
    assert await scheduling_routes.get_scheduled_chats("sched_example", request, limit=500) == [{"id": "owned", "title": "Previous report", "created_at": NOW}]
    admin = Request({"type": "http", "headers": [(b"x-authenticated-user-email", b"admin@example.com"), (b"x-authenticated-user-is-admin", b"true")]})
    assert await scheduling_routes.get_scheduled_chats("sched_example", admin, limit=500) == []


def test_changed_fields_use_native_version_names() -> None:
    doc = source()
    doc["versions"][0]["changed_fields"] = ["cron", "tz", "message_template", "title", "agent_id", "attributes"]
    assert scheduler_migration.convert_schedule(doc).versions[0]["changed_fields"] == ["attributes", "dynamic_agent_id", "name", "prompt", "trigger"]
