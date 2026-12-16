"""Runtime maintenance has independent authorization and deployment gates."""
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from common.models.rbac import Role, UserContext
from common.mongo_storage import MaintenancePauseChangedError, MongoStorage
from server import rbac, restapi

PATH = restapi.MAINTENANCE_PATH
HEADERS = {"Authorization": "Bearer example"}
PAUSE = {"action": "pause"}


@pytest.fixture
def api(monkeypatch: pytest.MonkeyPatch):
  monkeypatch.delenv("RAG_WRITES_PAUSED", raising=False)
  user = UserContext(subject="primary", email="primary@example.test", role=Role.READONLY, is_authenticated=True)
  org = AsyncMock(return_value=True)
  team = AsyncMock(return_value=True)
  storage = AsyncMock(spec=MongoStorage)
  storage.migration_writes_blocked = False
  storage.maintenance_status.return_value = {"paused": False}
  storage.set_paused.return_value = True
  monkeypatch.setattr(restapi, "redis_client", storage)
  monkeypatch.setattr(rbac, "_openfga_http_url", lambda: "http://openfga.example.test")
  monkeypatch.setattr(rbac, "_openfga_check_org_admin", org)
  monkeypatch.setattr(rbac, "_openfga_check_object", team)
  monkeypatch.setitem(restapi.app.dependency_overrides, rbac.require_authenticated_user, lambda: user)
  client = TestClient(restapi.app)
  yield client, user, org, team, storage
  client.close()


def test_requires_human_org_and_reserved_team_admin(api) -> None:
  client, user, org, team, storage = api
  assert client.get(PATH).status_code == 401
  response = client.post(PATH, json=PAUSE)
  assert response.status_code == 401
  org.return_value = False
  response = client.post(PATH, headers=HEADERS, json=PAUSE)
  assert response.status_code == 403
  team.assert_not_awaited()
  org.return_value = True
  team.return_value = False
  assert client.get(PATH, headers=HEADERS).status_code == 403
  team.assert_awaited_once_with(user, "admin", "team", "super-admins")
  for body in [PAUSE, {"action": "resume", "pause_id": uuid4().hex}]:
    response = client.post(PATH, headers=HEADERS, json=body)
    assert response.status_code == 403
  team.side_effect = RuntimeError("private")
  response = client.post(PATH, headers=HEADERS, json=PAUSE)
  assert response.status_code == 503
  storage.maintenance_status.assert_not_awaited()
  storage.set_paused.assert_not_awaited()


def test_rejects_deployment_pause_and_unverified_import(api, monkeypatch: pytest.MonkeyPatch) -> None:
  client, _, _, _, storage = api
  monkeypatch.setenv("RAG_WRITES_PAUSED", "true")
  response = client.post(PATH, headers=HEADERS, json=PAUSE)
  assert response.status_code == 409
  monkeypatch.delenv("RAG_WRITES_PAUSED")
  storage.migration_writes_blocked = True
  assert client.get(PATH, headers=HEADERS).status_code == 409
  response = client.post(PATH, headers=HEADERS, json=PAUSE)
  assert response.status_code == 409
  storage.set_paused.assert_not_awaited()


def test_status_invalidated_by_a_concurrent_resume_can_be_retried(api: tuple) -> None:
  client, _, _, _, storage = api
  storage.maintenance_status.side_effect = [MaintenancePauseChangedError("private"), {"paused": False}]
  response = client.get(PATH, headers=HEADERS)
  assert response.status_code == 503
  assert "private" not in response.text
  assert client.get(PATH, headers=HEADERS).json() == {"paused": False}


def test_super_admin_can_pause_and_resume_only_matching_pause(api) -> None:
  client, _, _, _, storage = api
  pause_id = uuid4().hex
  response = client.get(PATH, headers=HEADERS)
  assert response.json() == {"paused": False}
  assert response.headers["Cache-Control"] == "no-store"
  for body in [{"action": "resume"}, {"action": "resume", "pause_id": {"$ne": None}}, {"action": "drain"}]:
    response = client.post(PATH, headers=HEADERS, json=body)
    assert response.status_code == 422
  storage.set_paused.assert_not_awaited()
  storage.maintenance_status.return_value = {"paused": True, "pause_id": pause_id}
  response = client.post(PATH, headers=HEADERS, json=PAUSE)
  assert response.json() == storage.maintenance_status.return_value
  storage.set_paused.assert_awaited_once_with(True, "primary", None)
  resume = {"action": "resume", "pause_id": pause_id}
  storage.set_paused.return_value = False
  response = client.post(PATH, headers=HEADERS, json=resume)
  assert response.status_code == 409
  storage.set_paused.return_value = True
  storage.maintenance_status.return_value = {"paused": False}
  response = client.post(PATH, headers=HEADERS, json=resume)
  assert response.json() == {"paused": False}
  storage.set_paused.assert_awaited_with(False, "primary", pause_id)
