"""Native one-offs, Unix cron and concurrent version updates."""

import asyncio
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import pytest
from mongomock_motor import AsyncMongoMockClient

from autonomous_agents.config import Settings
from autonomous_agents.models import CronTrigger, TaskDefinition, TaskRun, TaskStatus
from autonomous_agents.services import delayed_runs
from autonomous_agents.services.mongo import MongoService, MongoTaskStoreAdapter, TaskConflictError
from autonomous_agents.services.schedule_validation import validate_trigger_frequency
from autonomous_agents.services.unix_cron import UnixCronTrigger

NOW = datetime(2026, 11, 30, 12, tzinfo=timezone.utc)


@pytest.fixture
def mongo(monkeypatch: pytest.MonkeyPatch) -> MongoService:
    service = MongoService(Settings(mongodb_database="test"))
    service.connect_with_client(AsyncMongoMockClient(tz_aware=True), primary_db="test")
    monkeypatch.setattr(delayed_runs, "get_mongo_service", lambda: service)
    monkeypatch.setattr(delayed_runs, "get_task_store", lambda: MongoTaskStoreAdapter(service))
    return service


def task_definition() -> TaskDefinition:
    return TaskDefinition(id="task-example", name="Example report", prompt="Read status",
                          dynamic_agent_id="agent-example", owner_id="owner@example.com", owner_sub="owner-sub",
                          enabled=False, trigger=CronTrigger(schedule="0 9 * * MON", timezone="UTC"))


def test_unix_weekdays_and_restricted_day_union() -> None:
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
    original = task_definition()
    await mongo.create_task(original)
    await mongo.update_task(original.id, original.model_copy(update={"prompt": "First edit"}))
    with pytest.raises(TaskConflictError):
        await mongo.update_task(original.id, original.model_copy(update={"prompt": "Lost edit"}))
    assert (await mongo.get_task(original.id)).prompt == "First edit"



async def test_due_one_off_runs_once_on_paused_parent(mongo: MongoService, monkeypatch: pytest.MonkeyPatch) -> None:
    task = task_definition()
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
    task = task_definition()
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



@pytest.mark.parametrize("failure_stage", ["lookup", "claim", "finish", "cancel"])
async def test_dispatch_failure_isolated_and_claims_not_replayed(mongo, monkeypatch, failure_stage):
    task = task_definition()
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
