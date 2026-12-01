"""Authorization, maintenance, and recovery contracts for the Redis migration."""
from __future__ import annotations

import asyncio
import json
import os
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from pymongo import AsyncMongoClient
from redis.asyncio import Redis

from common.models.rbac import Role, UserContext
from common.mongo_storage import MongoStorage
from server import rbac, redis_migration, restapi

PATH = redis_migration.REDIS_MIGRATION_PATH
HEADERS = {"Authorization": "Bearer example"}
CONFIRMATION = {"legacy_writers_stopped": True, "backup_verified": True}


@pytest.fixture
def api(monkeypatch: pytest.MonkeyPatch):
  monkeypatch.setenv("RAG_WRITES_PAUSED", "true")
  user = UserContext(subject="primary", email="primary@example.test", role=Role.READONLY, is_authenticated=True)
  authorize = AsyncMock(return_value=True)
  runner = AsyncMock(spec=redis_migration.RedisMigration)
  runner.status.return_value = {"state": "ready", "writes_paused": True}
  runner.start.return_value = {"state": "running", "writes_paused": True, "stage": "snapshot"}
  monkeypatch.setattr(rbac, "_openfga_http_url", lambda: "http://openfga.example.test")
  monkeypatch.setattr(rbac, "_openfga_check_org_admin", authorize)
  monkeypatch.setitem(restapi.app.dependency_overrides, rbac.require_authenticated_user, lambda: user)
  monkeypatch.setitem(restapi.app.dependency_overrides, restapi.get_redis_migration, lambda: runner)
  client = TestClient(restapi.app)
  yield client, user, authorize, runner
  client.close()


def test_status_and_start_only_allow_authenticated_org_admin_during_maintenance(api) -> None:
  client, _, authorize, runner = api
  response = client.get(PATH, headers=HEADERS)
  assert response.status_code == 200
  assert response.json() == {"state": "ready", "writes_paused": True}
  assert response.headers["Cache-Control"] == "no-store"
  runner.start.assert_not_awaited()

  response = client.post(PATH, headers=HEADERS, json=CONFIRMATION)
  assert response.status_code == 202
  assert response.json() == {"state": "running", "writes_paused": True, "stage": "snapshot"}
  runner.start.assert_awaited_once_with("primary")
  assert authorize.await_count == 2
  assert client.post("/v1/datasource", headers=HEADERS, json={}).status_code == 503
  assert client.put(PATH, headers=HEADERS, json=CONFIRMATION).status_code == 503


def test_migration_rejects_missing_token_service_accounts_and_unsafe_bypass(api, monkeypatch: pytest.MonkeyPatch) -> None:
  client, user, authorize, runner = api
  monkeypatch.setenv("CAIPE_UNSAFE_RBAC_BYPASS", "true")
  assert client.post(PATH, json=CONFIRMATION).status_code == 401
  monkeypatch.setitem(restapi.app.dependency_overrides, rbac.require_authenticated_user, lambda: user.model_copy(update={"subject_type": "service_account"}))
  assert client.post(PATH, headers=HEADERS, json=CONFIRMATION).status_code == 403
  authorize.assert_not_awaited()

  monkeypatch.setitem(restapi.app.dependency_overrides, rbac.require_authenticated_user, lambda: user)
  authorize.return_value = False
  assert client.post(PATH, headers=HEADERS, json=CONFIRMATION).status_code == 403
  authorize.assert_awaited_once()
  runner.start.assert_not_awaited()


def test_unpaused_unverified_server_blocks_ordinary_writes_and_reports_pause_required(api, monkeypatch: pytest.MonkeyPatch) -> None:
  client, _, _, runner = api
  monkeypatch.delenv("RAG_WRITES_PAUSED")
  monkeypatch.setattr(restapi, "redis_client", SimpleNamespace(migration_writes_blocked=True))
  blocked = {"state": "blocked", "reason": "writes_not_paused", "writes_paused": False}
  runner.status.return_value = blocked
  runner.start.return_value = blocked
  assert client.post("/v1/datasource", headers=HEADERS, json={}).status_code == 503
  assert client.get(PATH, headers=HEADERS).json() == blocked
  assert client.post(PATH, headers=HEADERS, json=CONFIRMATION).status_code == 409


@pytest.mark.parametrize("body", [{}, {"legacy_writers_stopped": 1, "backup_verified": True}, {**CONFIRMATION, "redis_url": "private-input"}])
def test_migration_confirmation_requires_two_explicit_booleans_without_echoing_input(api, body: dict) -> None:
  client, _, _, runner = api
  response = client.post(PATH, headers=HEADERS, json=body)
  assert response.status_code == 422
  assert "private-input" not in response.text
  runner.start.assert_not_awaited()


def test_migration_reports_not_needed_only_for_live_destination_without_digest(monkeypatch: pytest.MonkeyPatch) -> None:
  storage = AsyncMock()
  migration = redis_migration.RedisMigration(storage)
  monkeypatch.delenv("RAG_REDIS_MIGRATION_ENABLED", raising=False)
  storage.db.rag_migration_state.find_one.return_value = {"phase": "live"}
  assert asyncio.run(migration.status())["state"] == "not_needed"
  storage.db.rag_migration_state.find_one.return_value = {"phase": "live", "digest": "internal", "verified_records": 3}
  result = asyncio.run(migration.status())
  assert result["state"] == "live"
  assert result["verified_records"] == 3
  assert "digest" not in result


@pytest.mark.skipif(
  not os.getenv("RAG_TEST_MONGODB_URI") or not os.getenv("RAG_TEST_REDIS_URL"),
  reason="Set isolated RAG_TEST_MONGODB_URI and RAG_TEST_REDIS_URL to test Redis cutover",
)
def test_migration_admits_one_worker_and_reuses_exact_durable_snapshot(monkeypatch: pytest.MonkeyPatch) -> None:
  async def scenario() -> None:
    client = AsyncMongoClient(os.environ["RAG_TEST_MONGODB_URI"], tz_aware=True, retryWrites=False)
    database = f"rag_migration_test_{uuid4().hex}"
    storage = MongoStorage(client[database], client=client)
    legacy = Redis.from_url(os.environ["RAG_TEST_REDIS_URL"])
    monkeypatch.setenv("RAG_LEGACY_REDIS_URL", os.environ["RAG_TEST_REDIS_URL"])
    monkeypatch.setenv("RAG_REDIS_MIGRATION_ENABLED", "true")
    monkeypatch.setenv("RAG_WRITES_PAUSED", "true")
    key = "rag/datasource:primary"
    active_job = "job:active"
    initial = json.dumps({"datasource_id": "primary", "name": "Original"})
    original_verify = redis_migration.verify_snapshot
    first, second = redis_migration.RedisMigration(storage), redis_migration.RedisMigration(storage)
    try:
      await storage.setup(runtime=False)
      await legacy.set(key, initial)
      await legacy.hset(active_job, mapping={"status": "in_progress"})
      assert (await first.start("primary"))["state"] == "running"
      await asyncio.gather(*first.tasks)
      assert (await first.status())["failure_code"] == "active_legacy_jobs"
      # Once the snapshot attempt finishes, an operator can drain the legacy
      # job without needing to wait for the bounded write pause to expire.
      await asyncio.wait_for(legacy.delete(active_job), timeout=2)
      first_verification = AsyncMock(side_effect=ValueError("internal-data"))
      monkeypatch.setattr(redis_migration, "verify_snapshot", first_verification)
      assert (await first.status())["state"] == "failed"
      responses = await asyncio.gather(first.start("primary"), second.start("secondary"))
      assert all(response["state"] == "running" for response in responses)
      assert len(first.tasks | second.tasks) == 1
      await asyncio.gather(*(first.tasks | second.tasks))

      assert (await first.status())["failure_code"] == "verification_failed"
      first_verification.assert_awaited_once()
      await legacy.execute_command("CLIENT", "UNPAUSE")
      await legacy.set(key, json.dumps({"datasource_id": "primary", "name": "Changed"}))
      monkeypatch.setattr(redis_migration, "verify_snapshot", original_verify)
      retry = redis_migration.RedisMigration(storage)
      assert (await retry.start("primary"))["state"] == "running"
      await asyncio.gather(*retry.tasks)

      status = await retry.status()
      assert status["state"] == "verified"
      assert status["verified_records"] == 1
      assert "verified_at" in status
      assert (await storage.get(key)) == initial
      assert await retry.start("primary") == status
      assert not retry.tasks
    finally:
      await first.close()
      await second.close()
      await legacy.execute_command("CLIENT", "UNPAUSE")
      await legacy.delete(key, active_job)
      await legacy.aclose()
      await client.drop_database(database)
      await storage.aclose()

  asyncio.run(scenario())
