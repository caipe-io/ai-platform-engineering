"""Native one-offs, Unix cron and concurrent version updates."""

import asyncio
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from mongomock_motor import AsyncMongoMockClient
from pymongo.errors import AutoReconnect

from autonomous_agents.config import Settings
from autonomous_agents.models import CronTrigger, TaskDefinition, TaskRun, TaskStatus
from autonomous_agents.services import delayed_runs
from autonomous_agents.services.mongo import MongoService, MongoTaskStoreAdapter, TaskConflictError
from autonomous_agents.services.schedule_validation import validate_trigger_frequency
from autonomous_agents.services.unix_cron import UnixCronTrigger

NOW = datetime(2026, 11, 30, 12, tzinfo=timezone.utc)


@pytest.fixture
def mongo(monkeypatch: pytest.MonkeyPatch) -> MongoService:
    monkeypatch.setattr(delayed_runs, "_dispatcher", delayed_runs.DelayedRunDispatcher())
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
            request_id=uuid4(),
            run_at=NOW - timedelta(seconds=1),
            message_template="Run-specific prompt",
        ),
    )
    await asyncio.gather(delayed_runs.dispatch_due_runs(), delayed_runs.dispatch_due_runs())
    await drain_dispatcher()
    assert execute.await_count == 1
    assert execute.call_args.args[0].prompt == task.prompt
    assert execute.call_args.kwargs["prompt_override"] == "Run-specific prompt"
    assert execute.call_args.kwargs["run_id"] == created["one_off_run_id"]
    assert (await delayed_runs.list_delayed_runs(task.id))[0]["status"] == "succeeded"



async def test_interrupted_one_off_is_visible_without_replay(
    mongo: MongoService, monkeypatch: pytest.MonkeyPatch
) -> None:
    task = task_definition()
    await mongo.create_task(task)
    created = await delayed_runs.create_delayed_run(task, delayed_runs.DelayedRunCreate(delay_minutes=0, request_id=uuid4()))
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
            raise AutoReconnect("terminal write interrupted")
        return await update(query, change, **kwargs)
    monkeypatch.setattr(queue, "find_one_and_update", claim_run)
    monkeypatch.setattr(queue, "update_one", update_run)
    await delayed_runs.dispatch_due_runs()
    await asyncio.wait_for(drain_dispatcher(), timeout=2)
    assert (await queue.find_one({"_id": "good"}))["status"] == "succeeded"
    bad = await queue.find_one({"_id": "bad"})
    assert bad["status"] == ("pending" if failure_stage == "lookup" else "claimed" if failure_stage == "finish" else "failed")
    if failure_stage != "lookup":
        if failure_stage == "finish":
            monkeypatch.setattr(queue, "update_one", update)
        await delayed_runs.dispatch_due_runs()
        await drain_dispatcher()
        assert executed.count("bad") == (1 if failure_stage in {"finish", "cancel"} else 0)



async def test_cancelled_claim_fences_late_write_without_touching_another_worker(mongo):
    queue = delayed_runs.collection()
    await queue.insert_many([{"_id": "pending", "status": "pending"}, {"_id": "other", "status": "claimed", "dispatch_token": "other-worker"}])
    await delayed_runs._dispatcher.fail_interrupted("pending", "cancelled-worker")
    assert await queue.find_one_and_update({"_id": "pending", "status": "pending"}, {"$set": {"status": "claimed", "dispatch_token": "cancelled-worker"}}) is None
    await delayed_runs._dispatcher.fail_interrupted("other", "cancelled-worker")
    assert (await queue.find_one({"_id": "other"}))["status"] == "claimed"


async def drain_dispatcher():
    await asyncio.gather(*list(delayed_runs._dispatcher.running.values()), return_exceptions=True)


async def test_poll_fills_free_slot_while_an_execution_is_blocked(mongo, monkeypatch):
    task = task_definition()
    await mongo.create_task(task)
    first_started, release, second_started = asyncio.Event(), asyncio.Event(), asyncio.Event()
    async def execute(_task, **kwargs):
        if not first_started.is_set():
            first_started.set()
            await release.wait()
        else:
            second_started.set()
        return TaskRun(run_id=kwargs["run_id"], task_id=task.id, task_name=task.name, status=TaskStatus.SUCCESS)
    monkeypatch.setattr(delayed_runs, "execute_task", execute)
    await delayed_runs.create_delayed_run(task, delayed_runs.DelayedRunCreate(delay_minutes=0, request_id=uuid4()))
    await delayed_runs.dispatch_due_runs()
    await asyncio.wait_for(first_started.wait(), 1)
    await delayed_runs.create_delayed_run(task, delayed_runs.DelayedRunCreate(delay_minutes=0, request_id=uuid4()))
    await delayed_runs.dispatch_due_runs()
    await asyncio.wait_for(second_started.wait(), 1)
    release.set()
    await drain_dispatcher()


@pytest.mark.parametrize("claim_response_lost", [False, True])
async def test_outage_terminal_writes_recover_without_reexecution(mongo, monkeypatch, claim_response_lost):
    task = task_definition()
    await mongo.create_task(task)
    queue = delayed_runs.collection()
    monkeypatch.setattr(delayed_runs, "collection", lambda: queue)
    claim, update = queue.find_one_and_update, queue.update_one
    async def lost_claim(*args, **kwargs):
        await claim(*args, **kwargs)
        raise AutoReconnect("response lost")
    if claim_response_lost:
        monkeypatch.setattr(queue, "find_one_and_update", lost_claim)
    execute = AsyncMock(return_value=TaskRun(run_id="run", task_id=task.id, task_name=task.name, status=TaskStatus.SUCCESS))
    monkeypatch.setattr(delayed_runs, "execute_task", execute)
    created = await delayed_runs.create_delayed_run(task, delayed_runs.DelayedRunCreate(delay_minutes=0, request_id=uuid4()))
    monkeypatch.setattr(queue, "update_one", AsyncMock(side_effect=AutoReconnect("offline")))
    await delayed_runs.dispatch_due_runs()
    await drain_dispatcher()
    assert (await queue.find_one({"_id": created["one_off_run_id"]}))["status"] == "claimed"
    monkeypatch.setattr(queue, "update_one", update)
    await delayed_runs.dispatch_due_runs()
    await drain_dispatcher()
    assert execute.await_count == (0 if claim_response_lost else 1)
    assert (await queue.find_one({"_id": created["one_off_run_id"]}))["status"] == ("failed" if claim_response_lost else "succeeded")


@pytest.mark.parametrize("expression", ["R * * * *", "R(0-29)/5 * * * *"])
def test_random_cron_fields_rejected(expression):
    with pytest.raises(ValueError, match="Random"):
        UnixCronTrigger(expression)
    with pytest.raises(ValueError, match="Random"):
        validate_trigger_frequency(CronTrigger(schedule=expression, semantics="unix"), 1800)


def test_unix_dst_does_not_synthesize_extra_fires():
    trigger = UnixCronTrigger("10,40 1,2 * * *", "Europe/London")
    cursor = datetime(2027, 3, 28, tzinfo=timezone.utc)
    fires = []
    for _ in range(5):
        fire = trigger.get_next_fire_time(None if not fires else cursor, cursor)
        cursor = fire.astimezone(timezone.utc)
        fires.append(cursor)
    assert fires[0] == datetime(2027, 3, 28, 1, 10, tzinfo=timezone.utc)
    assert all((b-a).total_seconds() >= 1800 for a,b in zip(fires, fires[1:]))
    assert all(fire.minute in {10, 40} for fire in fires)


async def test_concurrent_ticks_share_the_service_execution_limit(mongo, monkeypatch):
    monkeypatch.setattr(delayed_runs, "get_settings", lambda: Settings(schedule_dispatch_concurrency=2))
    task = task_definition()
    await mongo.create_task(task)
    release, full = asyncio.Event(), asyncio.Event()
    active = maximum = count = 0
    async def execute(_task, **kwargs):
        nonlocal active, maximum, count
        active += 1
        count += 1
        maximum = max(maximum, active)
        if active == 2:
            full.set()
        await release.wait()
        active -= 1
        return TaskRun(run_id=kwargs["run_id"], task_id=task.id, task_name=task.name, status=TaskStatus.SUCCESS)
    monkeypatch.setattr(delayed_runs, "execute_task", execute)
    for _ in range(5):
        await delayed_runs.create_delayed_run(task, delayed_runs.DelayedRunCreate(delay_minutes=0, request_id=uuid4()))
    await asyncio.gather(delayed_runs.dispatch_due_runs(), delayed_runs.dispatch_due_runs())
    await asyncio.wait_for(full.wait(), 1)
    assert count == maximum == 2
    release.set()
    await drain_dispatcher()
    for _ in range(2):
        await delayed_runs.dispatch_due_runs()
        await drain_dispatcher()
    assert count == 5
    assert maximum == 2


async def test_shutdown_fences_a_suspended_poll(mongo, monkeypatch):
    task = task_definition()
    await mongo.create_task(task)
    await delayed_runs.create_delayed_run(task, delayed_runs.DelayedRunCreate(delay_minutes=0, request_id=uuid4()))
    queue = delayed_runs.collection()
    monkeypatch.setattr(delayed_runs, "collection", lambda: queue)
    find = queue.find
    entered, release = asyncio.Event(), asyncio.Event()
    class Cursor:
        def __init__(self, cursor): self.cursor = cursor
        def sort(self, *args): return self
        def limit(self, *args): return self
        async def __aiter__(self):
            entered.set()
            await release.wait()
            async for row in self.cursor:
                yield row
    monkeypatch.setattr(queue, "find", lambda *a, **k: Cursor(find(*a, **k)))
    execute = AsyncMock()
    monkeypatch.setattr(delayed_runs, "execute_task", execute)
    poll = asyncio.create_task(delayed_runs.dispatch_due_runs())
    await entered.wait()
    await delayed_runs.shutdown_dispatcher()
    release.set()
    await poll
    assert not delayed_runs._dispatcher.running
    execute.assert_not_awaited()


async def test_lost_create_response_is_deduplicated_by_request_id(mongo, monkeypatch):
    task = task_definition()
    await mongo.create_task(task)
    queue = delayed_runs.collection()
    monkeypatch.setattr(delayed_runs, "collection", lambda: queue)
    update = queue.update_one
    async def lose_response(*args, **kwargs):
        await update(*args, **kwargs)
        raise AutoReconnect("insert response lost")
    payload = delayed_runs.DelayedRunCreate(delay_minutes=1, request_id=uuid4())
    monkeypatch.setattr(queue, "update_one", lose_response)
    with pytest.raises(AutoReconnect):
        await delayed_runs.create_delayed_run(task, payload)
    monkeypatch.setattr(queue, "update_one", update)
    first, second = await asyncio.gather(delayed_runs.create_delayed_run(task, payload), delayed_runs.create_delayed_run(task, payload))
    assert first["one_off_run_id"] == second["one_off_run_id"]
    assert first["run_at"] == second["run_at"]
    assert await queue.count_documents({}) == 1
    with pytest.raises(delayed_runs.DelayedRunConflictError):
        await delayed_runs.create_delayed_run(task, payload.model_copy(update={"reason": "Different request"}))
    await delayed_runs.create_delayed_run(task, payload.model_copy(update={"request_id": uuid4()}))
    assert await queue.count_documents({}) == 2
