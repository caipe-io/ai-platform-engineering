"""Native scheduling endpoints preserve ownership and validate one-off requests."""

from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from autonomous_agents.models import CronTrigger, TaskDefinition
from autonomous_agents.routes import scheduling


@pytest.fixture
def api(monkeypatch: pytest.MonkeyPatch):
    task = TaskDefinition(
        id="task-example", name="Report", prompt="Read status", dynamic_agent_id="agent-example",
        owner_id="owner@example.com", owner_sub="owner-sub", enabled=False,
        trigger=CronTrigger(schedule="0 9 * * MON", timezone="UTC"), version=2,
        versions=[{"version": 1, "definition": {"prompt": "Earlier prompt"}}],
    )
    store = AsyncMock()
    store.get.return_value = task
    create = AsyncMock(return_value={"one_off_run_id": "run-example", "status": "pending"})
    update = AsyncMock(return_value={"id": task.id})
    monkeypatch.setattr(scheduling, "get_task_store", lambda: store)
    monkeypatch.setattr(scheduling, "create_delayed_run", create)
    monkeypatch.setattr(scheduling, "list_delayed_runs", AsyncMock(return_value=[]))
    monkeypatch.setattr(scheduling, "update_task", update)
    monkeypatch.setattr(scheduling, "validate_restore_target", AsyncMock(return_value=True))
    app = FastAPI()
    app.include_router(scheduling.router)
    return TestClient(app), task, create, update


@pytest.mark.parametrize("method,path,payload", [
    ("POST", "one-off-runs", {"delay_minutes": 5, "request_id": str(uuid4())}),
    ("GET", "one-off-runs", None),
    ("POST", "restore/1", None),
])
def test_foreign_task_is_rejected_before_read_or_write(api, method, path, payload):
    client, task, create, update = api
    response = client.request(method, f"/tasks/{task.id}/{path}", json=payload,
                              headers={"X-Authenticated-User-Email": "other@example.com"})
    assert response.status_code == 403
    create.assert_not_awaited()
    update.assert_not_awaited()


@pytest.mark.parametrize("payload", [{}, {"run_at": "2026-12-10T09:00:00Z", "delay_minutes": 5},
                                       {"run_at": "2026-12-10T09:00:00"}, {"delay_minutes": -1},
                                       {"delay_minutes": 5, "owner_id": "other@example.com"}])
def test_invalid_one_off_does_not_queue_work(api, payload):
    client, task, create, _ = api
    response = client.post(f"/tasks/{task.id}/one-off-runs", json={"request_id": str(uuid4()), **payload},
                           headers={"X-Authenticated-User-Email": task.owner_id})
    assert response.status_code == 422
    create.assert_not_awaited()


def test_missing_one_off_request_id_does_not_queue_work(api):
    client, task, create, _ = api
    response = client.post(f"/tasks/{task.id}/one-off-runs", json={"delay_minutes": 5},
                           headers={"X-Authenticated-User-Email": task.owner_id})
    assert response.status_code == 422
    create.assert_not_awaited()


def test_paused_task_one_off_keeps_authenticated_owner(api):
    client, task, create, _ = api
    response = client.post(f"/tasks/{task.id}/one-off-runs", json={"delay_minutes": 5, "request_id": str(uuid4())},
                           headers={"X-Authenticated-User-Email": task.owner_id})
    assert response.status_code == 201
    assert create.call_args.args[0].owner_sub == "owner-sub"
    assert create.call_args.args[0].enabled is False


def test_restore_reuses_native_edit_path_and_preserves_task_identity(api):
    client, task, _, update = api
    response = client.post(f"/tasks/{task.id}/restore/1", headers={"X-Authenticated-User-Email": task.owner_id})
    assert response.status_code == 200
    restored = update.call_args.args[1]
    assert restored.id == task.id and restored.owner_sub == task.owner_sub
    assert restored.prompt == "Earlier prompt" and restored.version == 2
    assert restored.enabled is False
    assert client.post(f"/tasks/{task.id}/restore/99").status_code == 404


def test_restore_discards_a_snapshot_runtime_projection(api):
    client, task, _, update = api
    task.versions[0]["definition"]["next_run_at"] = "2099-01-01T00:00:00Z"
    response = client.post(f"/tasks/{task.id}/restore/1", headers={"X-Authenticated-User-Email": task.owner_id})
    assert response.status_code == 200
    assert update.call_args.args[1].next_run_at is None


def test_conflicting_one_off_request_returns_conflict(api):
    client, task, create, _ = api
    create.side_effect = scheduling.DelayedRunConflictError("request_id was already used")
    response = client.post(f"/tasks/{task.id}/one-off-runs", json={"delay_minutes": 1, "request_id": str(uuid4())}, headers={"X-Authenticated-User-Email": task.owner_id})
    assert response.status_code == 409

@pytest.mark.parametrize("unavailable", [True, False])
def test_restore_checks_historical_target_as_current_owner_before_any_write(api, unavailable):
    client, task, _, update = api
    task.versions[0]["definition"].update(dynamic_agent_id="old-agent", enabled=True, owner_sub="forged")
    check = scheduling.validate_restore_target
    check.return_value = False
    if unavailable:
        check.side_effect = scheduling.DynamicAgentsClientError("private upstream detail")
    response = client.post(f"/tasks/{task.id}/restore/1", headers={"X-Authenticated-User-Email": task.owner_id})
    assert response.status_code == (503 if unavailable else 422)
    assert "private" not in response.text
    check.assert_awaited_once_with("old-agent", task.owner_id, task.owner_sub)
    update.assert_not_awaited()
