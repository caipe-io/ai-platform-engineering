"""Cutover preserves cron semantics, ownership, history and one-off admission."""

import asyncio
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import pytest
from mongomock_motor import AsyncMongoMockClient
from starlette.requests import Request

from autonomous_agents.config import Settings
from autonomous_agents.models import CronTrigger, TaskDefinition, TaskRun, TaskStatus
from autonomous_agents.routes import tasks
from autonomous_agents.services import delayed_runs, scheduler_migration
from autonomous_agents.services.mongo import MongoService, MongoTaskStoreAdapter, TaskConflictError
from autonomous_agents.services.schedule_validation import validate_trigger_frequency
from autonomous_agents.services.task_admission import TaskAdmissionError
from autonomous_agents.services.unix_cron import UnixCronTrigger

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


def test_imported_weekdays_and_restricted_day_union() -> None:
    sunday = UnixCronTrigger("0 9 * * 0").get_next_fire_time(None, NOW)
    assert sunday == datetime(2026, 12, 6, 9, tzinfo=timezone.utc)
    # The first of the month is Tuesday. Unix OR fires then, without waiting
    # for a first-of-month that is also Sunday.
    union = UnixCronTrigger("0 9 1 * 0").get_next_fire_time(None, NOW)
    assert union == datetime(2026, 12, 1, 9, tzinfo=timezone.utc)
    validate_trigger_frequency(CronTrigger(schedule="0 9 * * 7", semantics="unix"), 1800)
    with pytest.raises(ValueError, match="minimum"):
        validate_trigger_frequency(CronTrigger(schedule="*/5 * * * *", semantics="unix"), 1800)


async def test_version_compare_and_swap_rejects_lost_edits(mongo: MongoService) -> None:
    original = scheduler_migration.convert_schedule(source())
    await mongo.create_task(original)
    await mongo.update_task(original.id, original.model_copy(update={"prompt": "First edit"}))
    with pytest.raises(TaskConflictError):
        await mongo.update_task(original.id, original.model_copy(update={"prompt": "Lost edit"}))
    assert (await mongo.get_task(original.id)).prompt == "First edit"


async def test_due_one_off_runs_once_on_paused_parent(mongo: MongoService, monkeypatch: pytest.MonkeyPatch) -> None:
    task = scheduler_migration.convert_schedule(source())
    await mongo.create_task(task)
    execute = AsyncMock(
        return_value=TaskRun(run_id="run", task_id=task.id, task_name=task.name, status=TaskStatus.SUCCESS)
    )
    monkeypatch.setattr(delayed_runs, "execute_task", execute)
    created = await delayed_runs.create_delayed_run(
        task,
        delayed_runs.DelayedRunCreate(
            run_at=NOW - timedelta(seconds=1),
            message_template="Run-specific prompt",
            retry_num=2,
        ),
    )
    await asyncio.gather(delayed_runs.dispatch_due_runs(), delayed_runs.dispatch_due_runs())
    assert execute.await_count == 1
    assert execute.call_args.args[0].prompt == "Run-specific prompt"
    assert execute.call_args.kwargs["run_id"] == created["one_off_run_id"]
    assert (await delayed_runs.list_delayed_runs(task.id))[0]["status"] == "succeeded"


async def test_interrupted_one_off_is_visible_without_replay(
    mongo: MongoService, monkeypatch: pytest.MonkeyPatch
) -> None:
    task = scheduler_migration.convert_schedule(source())
    await mongo.create_task(task)
    created = await delayed_runs.create_delayed_run(task, delayed_runs.DelayedRunCreate(delay_minutes=0))
    await delayed_runs.collection().update_one(
        {"one_off_run_id": created["one_off_run_id"]}, {"$set": {"status": "claimed"}}
    )
    execute = AsyncMock()
    monkeypatch.setattr(delayed_runs, "execute_task", execute)
    await delayed_runs.recover_interrupted_runs()
    await delayed_runs.dispatch_due_runs()
    execute.assert_not_awaited()
    assert (await delayed_runs.list_delayed_runs(task.id))[0]["status"] == "failed"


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


async def test_cutover_cursor_is_strictly_after_exact_cron_boundary(mongo):
    boundary = NOW.replace(hour=9)
    mongo.settings.scheduler_migration_cutover_at = boundary
    doc = source()
    doc.update(enabled=True, cron="0 9 * * *")
    await mongo._require_primary().schedules.insert_one(doc)
    await scheduler_migration.migrate_schedules(mongo)
    saved = await mongo._tasks().find_one({"_id": doc["schedule_id"]})
    assert saved["schedule_cursor"]["due_at"] == boundary + timedelta(days=1)


@pytest.mark.parametrize("failure_stage", ["lookup", "claim", "finish", "cancel"])
async def test_dispatch_failure_isolated_and_claims_not_replayed(mongo, monkeypatch, failure_stage):
    task = scheduler_migration.convert_schedule(source())
    await mongo.create_task(task)
    queue = delayed_runs.collection()
    monkeypatch.setattr(delayed_runs, "collection", lambda: queue)
    for run_id in ["bad", "good"]:
        await queue.insert_one({"_id": run_id, "one_off_run_id": run_id, "task_id": task.id, "status": "pending", "run_at": NOW})
    good_started = asyncio.Event()
    bad_failed = asyncio.Event()
    executed = []
    async def execute(_task, **kwargs):
        run_id = kwargs["run_id"]
        executed.append(run_id)
        if run_id == "good":
            good_started.set()
            await bad_failed.wait()
        elif failure_stage == "cancel":
            await good_started.wait()
            bad_failed.set()
            raise asyncio.CancelledError()
        return TaskRun(run_id=run_id, task_id=task.id, task_name=task.name, status=TaskStatus.SUCCESS)
    monkeypatch.setattr(delayed_runs, "execute_task", execute)
    store = MongoTaskStoreAdapter(mongo)
    calls = 0
    async def get(task_id):
        nonlocal calls
        calls += 1
        if calls == 1 and failure_stage == "lookup":
            await good_started.wait()
            bad_failed.set()
            raise RuntimeError("lookup unavailable")
        return await mongo.get_task(task_id)
    monkeypatch.setattr(store, "get", get)
    monkeypatch.setattr(delayed_runs, "get_task_store", lambda: store)
    claim, update = queue.find_one_and_update, queue.update_one
    async def claim_run(query, *args, **kwargs):
        result = await claim(query, *args, **kwargs)
        if query["_id"] == "bad" and failure_stage == "claim":
            await good_started.wait()
            bad_failed.set()
            raise RuntimeError("claim response lost")
        return result
    async def update_run(query, change, **kwargs):
        if query["_id"] == "bad" and change.get("$set", {}).get("status") == "succeeded" and failure_stage == "finish":
            await good_started.wait()
            bad_failed.set()
            raise RuntimeError("terminal write interrupted")
        return await update(query, change, **kwargs)
    monkeypatch.setattr(queue, "find_one_and_update", claim_run)
    monkeypatch.setattr(queue, "update_one", update_run)
    await asyncio.wait_for(delayed_runs.dispatch_due_runs(), timeout=2)
    assert (await queue.find_one({"_id": "good"}))["status"] == "succeeded"
    bad = await queue.find_one({"_id": "bad"})
    assert bad["status"] == ("pending" if failure_stage == "lookup" else "failed")
    if failure_stage != "lookup":
        await delayed_runs.dispatch_due_runs()
        assert executed.count("bad") == (1 if failure_stage in {"finish", "cancel"} else 0)


async def test_cancelled_claim_fences_late_write_without_touching_another_worker(mongo):
    queue = delayed_runs.collection()
    await queue.insert_many([{"_id": "pending", "status": "pending"}, {"_id": "other", "status": "claimed", "dispatch_token": "other-worker"}])
    await delayed_runs._fail_interrupted_claim("pending", "cancelled-worker")
    assert await queue.find_one_and_update({"_id": "pending", "status": "pending"}, {"$set": {"status": "claimed", "dispatch_token": "cancelled-worker"}}) is None
    await delayed_runs._fail_interrupted_claim("other", "cancelled-worker")
    assert (await queue.find_one({"_id": "other"}))["status"] == "claimed"


async def test_deleted_import_does_not_return_if_copy_stopped_before_source_fence(mongo, monkeypatch):
    db = mongo._require_primary()
    await db.schedules.insert_one({**source(), "enabled": True})
    create = mongo.create_task

    async def create_then_delete(task, **kwargs):
        await create(task, **kwargs)
        await mongo.delete_task(task.id)
        raise RuntimeError("import interrupted before fencing")

    monkeypatch.setattr(mongo, "create_task", create_then_delete)
    with pytest.raises(RuntimeError, match="before fencing"):
        await scheduler_migration.migrate_schedules(mongo)
    monkeypatch.setattr(mongo, "create_task", create)
    receipt = await db.schedules.find_one({})
    assert receipt["execution_backend"] == "autonomous" and receipt["autonomous_task_deleted_at"]
    assert await scheduler_migration.migrate_schedules(mongo) == 0
    assert await mongo.get_task("sched_example") is None


async def test_failed_deletion_receipt_keeps_imported_task(mongo, monkeypatch):
    db = mongo._require_primary()
    await db.schedules.insert_one(source())
    await scheduler_migration.migrate_schedules(mongo)
    collection = db.schedules

    class DeletionDatabase:
        def __getitem__(self, name):
            return collection if name == mongo.settings.scheduler_schedules_collection else db[name]

    monkeypatch.setattr(mongo, "_require_primary", lambda: DeletionDatabase())
    monkeypatch.setattr(collection, "update_one", AsyncMock(side_effect=RuntimeError("receipt unavailable")))
    with pytest.raises(RuntimeError, match="receipt unavailable"):
        await mongo.delete_task("sched_example")
    assert await mongo.get_task("sched_example") is not None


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


async def test_migration_grandfathers_combined_active_usage_without_reenabling_paused_jobs(mongo: MongoService) -> None:
    mongo.settings.max_active_tasks_per_owner = 1
    native = TaskDefinition(id="native", name="Native", prompt="Report", owner_id="owner@example.com",
                            trigger=CronTrigger(schedule="0 9 * * *"))
    await mongo.create_task(native)
    enabled = {**source("sched_active"), "enabled": True}
    await mongo._require_primary().schedules.insert_many([enabled, source("sched_paused")])
    assert await scheduler_migration.migrate_schedules(mongo, dry_run=True) == 2
    assert await scheduler_migration.migrate_schedules(mongo) == 2
    assert await scheduler_migration.migrate_schedules(mongo) == 0
    imported = await mongo.get_task("sched_active")
    paused = await mongo.get_task("sched_paused")
    assert imported.enabled and not paused.enabled
    assert (await mongo.get_task("native")).enabled
    await mongo.update_task(imported.id, imported.model_copy(update={"prompt": "Edited while above limit"}))
    with pytest.raises(TaskAdmissionError):
        await mongo.create_task(native.model_copy(update={"id": "new"}))
    with pytest.raises(TaskAdmissionError):
        await mongo.update_task(paused.id, paused.model_copy(update={"enabled": True}))
    await mongo.update_task(native.id, native.model_copy(update={"enabled": False}))
    # At the limit is still full; grandfathering is not a permanent larger allowance.
    with pytest.raises(TaskAdmissionError):
        await mongo.update_task(paused.id, paused.model_copy(update={"enabled": True}))
    imported = await mongo.get_task(imported.id)
    await mongo.update_task(imported.id, imported.model_copy(update={"enabled": False}))
    assert (await mongo.update_task(paused.id, paused.model_copy(update={"enabled": True}))).enabled
