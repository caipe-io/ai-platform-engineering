"""Scheduler compatibility rejects invalid mapped task fields as client errors."""

from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from autonomous_agents.models import CronTrigger, TaskDefinition
from autonomous_agents.routes import legacy_schedules


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch) -> TestClient:
    task = TaskDefinition(
        id="sched_example",
        name="Example",
        dynamic_agent_id="agent-example",
        prompt="Example",
        trigger=CronTrigger(schedule="0 9 * * *"),
    )
    monkeypatch.setattr(legacy_schedules, "_owned_schedule", AsyncMock(return_value=task))
    app = FastAPI()
    app.include_router(legacy_schedules.router)
    return TestClient(app)


def test_invalid_timezone_on_create_returns_validation_error(client: TestClient) -> None:
    response = client.post(
        "/schedules",
        json={
            "title": "Example",
            "agent_id": "agent-example",
            "message_template": "Example",
            "cron": "0 9 * * *",
            "tz": "Invalid/Timezone",
        },
    )
    assert response.status_code == 422
    assert "Unknown IANA timezone" in response.text


@pytest.mark.parametrize("payload", [{"tz": "Invalid/Timezone"}, {"cron": None}, {"enabled": None}])
def test_invalid_patch_returns_validation_error(client: TestClient, payload: dict) -> None:
    response = client.patch("/schedules/sched_example", json=payload)
    assert response.status_code == 422
