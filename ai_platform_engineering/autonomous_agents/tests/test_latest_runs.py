"""Latest-run summaries stay complete, small and scoped to visible tasks."""

from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from mongomock_motor import AsyncMongoMockClient

from autonomous_agents.config import Settings
from autonomous_agents.models import CronTrigger, TaskDefinition, TaskRun, TaskStatus
from autonomous_agents.routes import tasks as tasks_route
from autonomous_agents.services.mongo import MongoRunStoreAdapter, MongoService


@pytest.mark.asyncio
async def test_latest_runs_are_not_limited_by_other_tasks_history() -> None:
    service = MongoService(settings=Settings(credential_kms_cmk_id=None))
    service.connect_with_client(AsyncMongoMockClient())
    start = datetime(2026, 1, 1, tzinfo=timezone.utc)
    for i in range(502):
        await service.record_run(
            TaskRun(
                run_id=f"run-{i}",
                task_id="quiet" if i < 2 else "busy",
                task_name="Report",
                status=TaskStatus.FAILED if i == 1 else TaskStatus.SUCCESS,
                started_at=start + timedelta(minutes=i),
                response_full="Large private output",
                request_prompt="Private prompt",
                events=[{"private": "event"}],
            )
        )
    summaries = await MongoRunStoreAdapter(service).latest_by_tasks(["quiet", "never-ran"])
    assert len(summaries) == 1
    assert summaries[0].run_id == "run-1"
    assert summaries[0].status == TaskStatus.FAILED
    assert set(summaries[0].model_dump()) == {"run_id", "task_id", "status", "started_at", "finished_at"}
    assert await service.latest_runs_by_tasks([]) == []
    both = {run.task_id: run.run_id for run in await service.latest_runs_by_tasks(["quiet", "busy"])}
    assert both == {"quiet": "run-1", "busy": "run-501"}


@pytest.mark.parametrize("admin", [False, True])
def test_latest_route_queries_only_tasks_the_caller_can_list(admin: bool) -> None:
    mine = TaskDefinition(
        id="mine",
        name="Report",
        prompt="Report",
        owner_id="user@example.com",
        dynamic_agent_id="agent-a",
        trigger=CronTrigger(schedule="0 9 * * *"),
    )
    other = mine.model_copy(update={"id": "other", "owner_id": "other@example.com"})
    orphan = mine.model_copy(update={"id": "orphan", "owner_id": None})
    task_store = AsyncMock()
    task_store.list_all.return_value = [mine, other, orphan]
    task_store.list_by_owner.return_value = [mine]
    run_store = AsyncMock()
    run_store.latest_by_tasks.return_value = []
    app = FastAPI()
    app.include_router(tasks_route.router)
    with (
        patch.object(tasks_route, "get_task_store", return_value=task_store),
        patch.object(tasks_route, "get_run_store", return_value=run_store),
    ):
        response = TestClient(app).get(
            "/runs/latest",
            headers={
                "X-Authenticated-User-Email": "user@example.com",
                "X-Authenticated-User-Is-Admin": str(admin).lower(),
            },
        )
    assert response.status_code == 200
    assert response.json() == []
    run_store.latest_by_tasks.assert_awaited_once_with(["mine", "other", "orphan"] if admin else ["mine"])
    if not admin:
        task_store.list_by_owner.assert_awaited_once_with("user@example.com")
        task_store.list_all.assert_not_awaited()
