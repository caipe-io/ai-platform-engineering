"""Authorization, maintenance, and recovery contracts for the Redis migration."""
from __future__ import annotations

import asyncio
import json
import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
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
HEADERS = {"Authorization": "Bearer example", "X-RAG-Migration-Version": "2"}
CONFIRMATION = {"backup_verified": True, "drain_id": "a" * 32}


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
  monkeypatch.setattr(rbac, "_openfga_check_object", AsyncMock(return_value=True))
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
  runner.start.assert_awaited_once_with("primary", drain_id=CONFIRMATION["drain_id"])
  assert authorize.await_count == 2
  assert client.post("/v1/datasource", headers=HEADERS, json={}).status_code == 503
  assert client.put(PATH, headers=HEADERS, json=CONFIRMATION).status_code == 503


def test_migration_only_allows_legacy_drain(api) -> None:
  client, _, authorize, runner = api
  for action in ["drain", "pause", "resume"]:
    response = client.post(PATH, json={"action": action})
    assert response.status_code == 401
  authorize.assert_not_awaited()
  response = client.post(PATH, headers=HEADERS, json={"action": "drain"})
  assert response.status_code == 202
  runner.start.assert_awaited_once_with("primary", drain=True)
  for action in ["pause", "resume"]:
    response = client.post(PATH, headers=HEADERS, json={"action": action})
    assert response.status_code == 422


def test_legacy_drain_rejects_other_clients_and_changed_data(monkeypatch: pytest.MonkeyPatch) -> None:
  async def scenario() -> None:
    runner = redis_migration.RedisMigration(AsyncMock())
    runner._update = AsyncMock()
    legacy = AsyncMock()
    legacy.client_list.return_value = [{}, {}]
    monkeypatch.setenv("RAG_LEGACY_REDIS_URL", "redis://example.test")
    monkeypatch.setattr(redis_migration.Redis, "from_url", lambda *_args, **_kwargs: legacy)
    with pytest.raises(redis_migration.MigrationFailure, match="legacy_clients_connected"):
      await runner._read_legacy("test")
    legacy.execute_command.assert_not_awaited()
    legacy.aclose.assert_awaited_once()
    legacy.client_list.side_effect = [[{}], [{}, {}]]
    with pytest.raises(redis_migration.MigrationFailure, match="legacy_clients_connected"):
      await runner._read_legacy("test")
    legacy.execute_command.assert_awaited_with("CLIENT", "UNPAUSE")
    runner._read_legacy = AsyncMock(return_value=[])
    monkeypatch.setattr(redis_migration, "AsyncGridFSBucket", lambda *_args, **_kwargs: AsyncMock())
    with pytest.raises(redis_migration.MigrationFailure, match="source_changed"):
      await runner._snapshot({"owner": "test", "drain_digest": "changed"}, False)
    runner._update.assert_awaited_with("test", drain_digest=None, snapshot_id=None)

  asyncio.run(scenario())


@pytest.mark.parametrize("lost_reply", [TimeoutError, asyncio.CancelledError])
def test_attempted_pause_always_unpauses_on_lost_reply(monkeypatch: pytest.MonkeyPatch, lost_reply: type[BaseException]) -> None:
  async def scenario() -> None:
    legacy = AsyncMock()
    legacy.client_list.return_value = [{}]
    legacy.execute_command.side_effect = [lost_reply(), "OK"]
    monkeypatch.setenv("RAG_LEGACY_REDIS_URL", "redis://example.test")
    monkeypatch.setattr(redis_migration.Redis, "from_url", lambda *_args, **_kwargs: legacy)
    runner = redis_migration.RedisMigration(AsyncMock())
    expected = asyncio.CancelledError if lost_reply is asyncio.CancelledError else redis_migration.MigrationFailure
    with pytest.raises(expected):
      await runner._read_legacy("test")
    legacy.execute_command.assert_awaited_with("CLIENT", "UNPAUSE")
    legacy.aclose.assert_awaited_once()

  asyncio.run(scenario())


def test_unpause_error_rejects_successful_scan(monkeypatch: pytest.MonkeyPatch) -> None:
  async def scenario() -> None:
    legacy = AsyncMock()
    legacy.client_list.return_value = [{}]
    legacy.execute_command.side_effect = ["OK", TimeoutError()]
    monkeypatch.setenv("RAG_LEGACY_REDIS_URL", "redis://example.test")
    monkeypatch.setattr(redis_migration.Redis, "from_url", lambda *_args, **_kwargs: legacy)
    monkeypatch.setattr(redis_migration, "snapshot_redis", AsyncMock(return_value=[{"key": "example"}]))
    runner = redis_migration.RedisMigration(AsyncMock())
    runner._update = AsyncMock()
    with pytest.raises(redis_migration.MigrationFailure, match="legacy_unpause_failed"):
      await runner._read_legacy("test")
    legacy.aclose.assert_awaited_once()

  asyncio.run(scenario())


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


@pytest.mark.parametrize("body", [{}, {"backup_verified": True}, {**CONFIRMATION, "drain_id": {"$ne": None}}, {"legacy_writers_stopped": 1, "backup_verified": True}, {**CONFIRMATION, "redis_url": "private-input"}])
def test_migration_rejects_extra_fields_without_echoing_input(api, body: dict) -> None:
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


requires_databases = pytest.mark.skipif(
  not os.getenv("RAG_TEST_MONGODB_URI") or not os.getenv("RAG_TEST_REDIS_URL"),
  reason="Set isolated RAG_TEST_MONGODB_URI and RAG_TEST_REDIS_URL to test Redis cutover",
)


@asynccontextmanager
async def isolated_cutover(monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[tuple[MongoStorage, Redis]]:
  client = AsyncMongoClient(os.environ["RAG_TEST_MONGODB_URI"], tz_aware=True, retryWrites=False)
  database = f"rag_migration_test_{uuid4().hex}"
  storage = MongoStorage(client[database], client=client)
  legacy = Redis.from_url(os.environ["RAG_TEST_REDIS_URL"])
  monkeypatch.setenv("RAG_LEGACY_REDIS_URL", os.environ["RAG_TEST_REDIS_URL"])
  monkeypatch.setenv("RAG_REDIS_MIGRATION_ENABLED", "true")
  monkeypatch.setenv("RAG_WRITES_PAUSED", "true")
  try:
    await storage.setup(runtime=False)
    yield storage, legacy
  finally:
    await legacy.aclose()
    await client.drop_database(database)
    await storage.aclose()


@requires_databases
def test_cooperative_stop_and_resume_from_sealed_checkpoint(monkeypatch: pytest.MonkeyPatch) -> None:
  async def scenario() -> None:
    async with isolated_cutover(monkeypatch) as (storage, legacy):
      first, second = redis_migration.RedisMigration(storage), redis_migration.RedisMigration(storage)
      keys = ["rag/datasource:primary", "rag/datasource:secondary"]
      original = redis_migration.import_snapshot
      checkpoint, proceed = asyncio.Event(), asyncio.Event()

      async def interrupt(*args, **kwargs) -> None:
        report = kwargs["progress"]

        async def report_first(done: int, total: int, entries: int, size: int) -> None:
          # Make the first durable progress report land between the two writes.
          if done == 1:
            await report(done, total, entries, size)
            checkpoint.set()
            await proceed.wait()

        await original(*args, **{**kwargs, "progress": report_first})

      try:
        await legacy.mset(dict.fromkeys(keys, "original"))
        await legacy.aclose()
        await first.start("primary", drain=True)
        await asyncio.gather(*first.tasks)
        monkeypatch.setattr(redis_migration, "import_snapshot", interrupt)
        run = await first.start("primary", drain_id=(await first.status())["drain_id"])
        await asyncio.wait_for(checkpoint.wait(), 10)
        assert not (await second.stop(uuid4().hex, "admin"))["stopping"]
        assert (await second.stop(run["run_id"], "admin"))["stopping"]
        proceed.set()
        await asyncio.gather(*first.tasks)
        state = await second.status()
        assert state["state"] == "stopped" and state["writes_paused"] and state["progress"]["completed"] == 1
        assert await storage.db.rag_datasources.count_documents({}) == 1
        await legacy.set(keys[1], "changed")
        monkeypatch.setattr(redis_migration, "import_snapshot", original)
        legacy_query = {"_id": redis_migration.MIGRATION_ID, "$or": [
          {"lease_until": {"$exists": False}}, {"lease_until": {"$lte": redis_migration.utcnow()}},
        ]}
        assert await first.runs.find_one(legacy_query) is None
        await second.start("secondary", drain_id=state["drain_id"])
        await asyncio.gather(*second.tasks)
        verified = await second.status()
        assert verified["state"] == "verified" and verified["verified_records"] == 2
        assert await storage.get(keys[1]) == "original"
      finally:
        await first.close()
        await second.close()
        await legacy.delete(*keys)

  asyncio.run(scenario())


@requires_databases
def test_migration_admits_one_worker_and_reuses_exact_durable_snapshot(monkeypatch: pytest.MonkeyPatch) -> None:
  async def run(storage: MongoStorage, legacy: Redis) -> None:
    key = "rag/datasource:primary"
    active_job = "job:active"
    initial = json.dumps({"datasource_id": "primary", "name": "Original"})
    original_verify = redis_migration.verify_snapshot
    first, second = redis_migration.RedisMigration(storage), redis_migration.RedisMigration(storage)
    try:
      await legacy.set(key, initial)
      await legacy.hset(active_job, mapping={"status": "in_progress"})
      await legacy.aclose()
      assert (await first.start("primary"))["drained"] is False
      assert (await first.start("primary", drain=True))["state"] == "running"
      await asyncio.gather(*first.tasks)
      assert (await first.status())["failure_code"] == "active_legacy_jobs"
      # Once the snapshot attempt finishes, an operator can drain the legacy
      # job without needing to wait for the bounded write pause to expire.
      await asyncio.wait_for(legacy.delete(active_job), timeout=2)
      await legacy.aclose()
      assert (await first.status())["active_jobs"] == 1
      assert (await first.start("primary", drain=True))["state"] == "running"
      await asyncio.gather(*first.tasks)
      assert (await first.status())["drained"] is True
      first_verification = AsyncMock(side_effect=ValueError("internal-data"))
      monkeypatch.setattr(redis_migration, "verify_snapshot", first_verification)
      assert (await first.status())["state"] == "ready"
      stale_id = (await first.status())["drain_id"]
      acquire = first.runs.find_one_and_update

      async def replace_drain(*args, **kwargs):
        # Simulate another admin draining between the status check and acquisition.
        await second.start("secondary", drain=True)
        await asyncio.gather(*second.tasks)
        return await acquire(*args, **kwargs)

      with monkeypatch.context() as patch:
        patch.setattr(first.runs, "find_one_and_update", replace_drain)
        stale = await first.start("primary", drain_id=stale_id)
      assert stale["state"] == "ready" and stale["drain_id"] != stale_id and not first.tasks
      rejected = await first.start("primary", drain_id=stale_id)
      assert rejected == stale and not first.tasks
      current = stale["drain_id"]
      responses = await asyncio.gather(first.start("primary", drain_id=current), second.start("secondary", drain_id=current))
      assert all(response["state"] == "running" for response in responses)
      assert len(first.tasks | second.tasks) == 1
      await asyncio.gather(*(first.tasks | second.tasks))

      assert (await first.status())["failure_code"] == "verification_failed"
      first_verification.assert_awaited_once()
      await legacy.execute_command("CLIENT", "UNPAUSE")
      await legacy.set(key, json.dumps({"datasource_id": "primary", "name": "Changed"}))
      monkeypatch.setattr(redis_migration, "verify_snapshot", original_verify)
      retry = redis_migration.RedisMigration(storage)
      resumed = await retry.start("primary", drain_id=(await retry.status())["drain_id"])
      assert resumed["state"] == "running"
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

  async def scenario() -> None:
    async with isolated_cutover(monkeypatch) as (storage, legacy):
      await run(storage, legacy)

  asyncio.run(scenario())


def test_stop_is_admin_only_and_targets_a_specific_run(api) -> None:
  client, _, authorize, runner = api
  run_id = uuid4().hex
  runner.stop.return_value = {"state": "running", "run_id": run_id, "stopping": True, "writes_paused": True}
  body = {"action": "stop", "run_id": run_id}
  response = client.post(PATH, json=body)
  assert response.status_code == 401
  response = client.post(PATH, headers=HEADERS, json={**body, "run_id": {"$ne": None}})
  assert response.status_code == 422
  authorize.return_value = False
  response = client.post(PATH, headers=HEADERS, json=body)
  assert response.status_code == 403
  runner.stop.assert_not_awaited()
  authorize.return_value = True
  response = client.post(PATH, headers=HEADERS, json=body)
  assert response.status_code == 202
  runner.stop.assert_awaited_once_with(run_id, "primary")
  runner.stop.return_value["run_id"] = uuid4().hex
  response = client.post(PATH, headers=HEADERS, json=body)
  assert response.status_code == 409


def test_stop_at_list_checkpoint_and_resume_without_skipping_incomplete_record() -> None:
  async def scenario() -> None:
    storage = AsyncMock()
    records = [
      {"key": "job:a", "type": "hash", "value": {"status": "completed"}},
      {"key": "job:a:errors", "type": "list", "value": ["error"] * 101},
    ]
    state = storage.db.rag_migration_state
    state.find_one.return_value = {
      "digest": redis_migration.snapshot_digest(records), "phase": "importing", "import_source": "admin_ui",
    }
    progress = []

    async def stop_after_batch(done: int, total: int, entries: int, size: int) -> None:
      progress.append((done, total, entries, size))
      if entries == 50:
        raise redis_migration.StopRequested()

    with pytest.raises(redis_migration.StopRequested):
      await redis_migration.import_snapshot(storage, records, import_source="admin_ui", progress=stop_after_batch)
    assert progress[-1] == (1, 2, 50, 101)
    state.update_one.assert_not_awaited()
    assert storage.db.rag_job_errors.replace_one.await_count == 50
    await redis_migration.import_snapshot(storage, records, import_source="admin_ui", resume_after=progress[-1][0])
    storage.db.rag_jobs.replace_one.assert_awaited_once()
    assert storage.db.rag_job_errors.replace_one.await_count == 151
    state.update_one.assert_awaited_once()

  asyncio.run(scenario())


def test_mixed_version_ui_cannot_start_over_a_stopped_run(api) -> None:
  client, _, _, runner = api
  runner.status.return_value = {"state": "stopped", "writes_paused": True, "run_id": uuid4().hex}
  old = client.get(PATH, headers={"Authorization": "Bearer example"})
  assert old.json() == {"state": "blocked", "reason": "upgrade_required", "writes_paused": True}
  current = client.get(PATH, headers=HEADERS)
  assert current.json()["state"] == "stopped"
  legacy = client.post(PATH, headers=HEADERS, json={"legacy_writers_stopped": True, "backup_verified": True})
  assert legacy.status_code == 422
  runner.start.assert_not_awaited()
