"""Persistence and worker recovery contracts against an isolated MongoDB."""
from __future__ import annotations

import asyncio
import json
import os
from collections.abc import Awaitable, Callable
from datetime import timedelta
from typing import Any
from uuid import uuid4

import pytest
from pymongo import AsyncMongoClient
from pymongo.asynchronous.collection import AsyncCollection
from pymongo.results import DeleteResult

from common.ingestor_listener import ingestion_claim
from common.job_manager import JobManager, JobStatus
from common.metadata_storage import MetadataStorage
from common.models.rag import DataSourceInfo
from common.mongo_storage import MaintenancePauseChangedError, MongoStorage, CURRENT_CLAIM, utcnow

pytestmark = pytest.mark.skipif(not os.getenv("RAG_TEST_MONGODB_URI"), reason="Set RAG_TEST_MONGODB_URI to an isolated MongoDB for persistence tests")


async def isolated(test: Callable[[MongoStorage], Awaitable[None]], *, setup: bool = True) -> None:
  client = AsyncMongoClient(os.environ["RAG_TEST_MONGODB_URI"], tz_aware=True)
  name = "rag_test_" + uuid4().hex
  storage = MongoStorage(client[name], client=client)
  try:
    if setup:
      await storage.db.rag_migration_state.insert_one({"_id": "redis-to-mongo", "phase": "live"})
      await storage.setup()
    await test(storage)
  finally:
    await client.drop_database(name)
    await storage.aclose()


def test_claim_excludes_competing_workers_and_fences_expired_owner():
  async def scenario(storage):
    metadata = MetadataStorage(storage)
    jobs = JobManager(storage=storage)
    source = DataSourceInfo(datasource_id="primary", ingestor_id="example:primary", source_type="example", last_updated=None)
    first = await storage.acquire_datasource("primary")
    assert first and await storage.acquire_datasource("primary") is None
    marker = CURRENT_CLAIM.set(first)
    await metadata.store_datasource_info(source)
    assert await jobs.upsert_job("first", datasource_id="primary", status=JobStatus.IN_PROGRESS)
    assert await jobs.increment_progress("first") == 1
    CURRENT_CLAIM.reset(marker)
    past = utcnow() - timedelta(seconds=1)
    await storage.db.rag_datasource_claims.update_one({"_id": "primary"}, {"$set": {"lease_until": past}})
    await storage.db.rag_jobs.update_one({"_id": "first"}, {"$set": {"claim_until": past}})
    second = await storage.acquire_datasource("primary")
    assert second["generation"] > first["generation"]
    marker = CURRENT_CLAIM.set(first)
    assert await jobs.increment_progress("first") == -1
    with pytest.raises(RuntimeError):
      await metadata.store_datasource_info(source)
    CURRENT_CLAIM.reset(marker)
    await storage.recover_interrupted()
    assert (await jobs.get_job("first")).status == JobStatus.FAILED
    marker = CURRENT_CLAIM.set(second)
    await metadata.store_datasource_info(source)
    assert await jobs.upsert_job("second", datasource_id="primary", status=JobStatus.IN_PROGRESS)
    await storage.release_datasource(first)
    assert await jobs.increment_progress("second") == 1
    CURRENT_CLAIM.reset(marker)
  asyncio.run(isolated(scenario))


def test_concurrent_counters_errors_termination_and_history():
  async def scenario(storage):
    jobs = JobManager(storage=storage, max_jobs_per_datasource=2)
    await jobs.upsert_job("primary", datasource_id="source", status=JobStatus.IN_PROGRESS)
    await asyncio.gather(*(jobs.increment_progress("primary") for _ in range(50)))
    await jobs.add_error_msg("primary", "first")
    await jobs.add_error_msg("primary", "second")
    record = await jobs.get_job("primary")
    assert record.progress_counter == 50 and record.error_msgs == ["first", "second"]
    await jobs.terminate_job("primary")
    assert await jobs.increment_progress("primary") == -1
    assert not await jobs.upsert_job("primary", status=JobStatus.COMPLETED)
    for index in range(4):
      await jobs.upsert_job(f"completed-{index}", datasource_id="source", status=JobStatus.COMPLETED)
    assert len(await jobs.get_jobs_by_datasource("source")) == 2
  asyncio.run(isolated(scenario))


def test_commands_claim_once_and_recover_crash_before_datasource_claim(monkeypatch):
  async def scenario(storage):
    jobs = JobManager(storage=storage)
    await jobs.upsert_job("primary", datasource_id="source")
    await storage.enqueue("example", json.dumps({"job_id": "primary"}))
    claims = await asyncio.gather(*(storage.claim_command("example") for _ in range(10)))
    assert len([claim for claim in claims if claim]) == 1
    command = next(claim for claim in claims if claim)
    await storage.db.rag_commands.update_one({"_id": command["_id"]}, {"$set": {"lease_until": utcnow() - timedelta(seconds=1)}})
    await storage.set_paused(True, "admin")
    original = AsyncCollection.update_one

    async def interrupt(collection, *args, **kwargs):
      if collection.name == "rag_jobs":
        raise TimeoutError("recovery interrupted")
      return await original(collection, *args, **kwargs)

    with monkeypatch.context() as patch:
      patch.setattr(AsyncCollection, "update_one", interrupt)
      with pytest.raises(TimeoutError):
        await storage.recover_interrupted()
    status = await storage.maintenance_status()
    assert status["commands"] == 1 and status["jobs"] == 0
    await MongoStorage(storage.db).recover_interrupted()
    assert (await storage.maintenance_status())["commands"] == 0
    assert (await jobs.get_job("primary")).status == JobStatus.FAILED
    assert await storage.claim_command("example") is None
    assert (await storage.db.rag_commands.find_one({"_id": command["_id"]}))["state"] == "failed"
  asyncio.run(isolated(scenario))


def test_old_pending_command_stays_active_during_claim():
  async def scenario(storage):
    jobs = JobManager(storage=storage)
    await jobs.upsert_job("primary", datasource_id="source")
    await storage.db.rag_jobs.update_one({"_id": "primary"}, {"$set": {"created_at": 1}})
    await storage.enqueue("example", json.dumps({"job_id": "primary"}))
    assert not await jobs.fail_stale_pending_job("primary")
    assert await storage.claim_command("example")
    assert not await jobs.fail_stale_pending_job("primary")
    assert (await jobs.get_job("primary")).status == JobStatus.PENDING
    assert await storage.acquire_datasource("source", "primary")
  asyncio.run(isolated(scenario))


def test_datasource_claim_rejects_terminal_job_without_retaining_lock():
  async def scenario(storage):
    jobs = JobManager(storage=storage)
    await jobs.upsert_job("primary", datasource_id="source", status=JobStatus.FAILED)
    assert await storage.acquire_datasource("source", "primary") is None
    assert await storage.acquire_datasource("source")
  asyncio.run(isolated(scenario))


def test_claim_scope_survives_callback_tasks_and_release_fails_incomplete_job():
  async def scenario(storage):
    jobs = JobManager(storage=storage)
    async with ingestion_claim(storage, "primary") as acquired:
      assert acquired
      await jobs.upsert_job("primary", datasource_id="primary", status=JobStatus.IN_PROGRESS)
      assert await asyncio.create_task(jobs.increment_progress("primary")) == 1
    assert CURRENT_CLAIM.get() is None
    assert (await jobs.get_job("primary")).status == JobStatus.FAILED
  asyncio.run(isolated(scenario))


@pytest.mark.parametrize("paused", ["true", "false"])
def test_direct_redis_upgrade_stops_before_any_writes(monkeypatch, paused: str) -> None:
  monkeypatch.delenv("RAG_INITIALIZE_MONGODB", raising=False)
  monkeypatch.setenv("RAG_WRITES_PAUSED", paused)

  async def scenario(storage: MongoStorage) -> None:
    with pytest.raises(RuntimeError, match="Return to CAIPE 1.6"):
      await storage.setup()
    assert not storage._setup_complete
    assert await storage.db.list_collection_names() == []

  asyncio.run(isolated(scenario, setup=False))


def test_new_database_requires_initialization_only_once(monkeypatch) -> None:
  async def scenario(storage: MongoStorage) -> None:
    monkeypatch.setenv("RAG_INITIALIZE_MONGODB", "true")
    await asyncio.gather(storage.setup(), MongoStorage(storage.db).setup())
    marker = await storage.db.rag_migration_state.find_one({"_id": "redis-to-mongo"})
    assert marker["phase"] == "live" and "digest" not in marker
    monkeypatch.delenv("RAG_INITIALIZE_MONGODB")
    await MongoStorage(storage.db).setup()
    assert await storage.db.rag_migration_state.find_one({}) == marker

  asyncio.run(isolated(scenario, setup=False))


@pytest.mark.parametrize("legacy", ["REDIS_URL", "RAG_LEGACY_REDIS_URL", "rag_ingestion_sources", "rag_jobs", "rag_migration_snapshots.files"])
def test_initialization_rejects_legacy_or_existing_data(monkeypatch, legacy: str) -> None:
  monkeypatch.setenv("RAG_INITIALIZE_MONGODB", "true")

  async def scenario(storage: MongoStorage) -> None:
    if legacy.isupper():
      monkeypatch.setenv(legacy, "redis://rag-redis")
    else:
      await storage.db[legacy].insert_one({"_id": "existing"})
    with pytest.raises(RuntimeError, match="Return to CAIPE 1.6"):
      await storage.setup()
    assert await storage.db.rag_migration_state.find_one({}) is None
    assert "rag_commands" not in await storage.db.list_collection_names()

  asyncio.run(isolated(scenario, setup=False))


@pytest.mark.parametrize("phase", ["verified", "live"])
def test_setup_preserves_completed_migration_data_and_artifacts(phase: str) -> None:
  async def scenario(storage: MongoStorage) -> None:
    source = DataSourceInfo(datasource_id="primary", ingestor_id="example:primary", source_type="example", last_updated=None)
    await storage.db.rag_datasources.insert_one({"_id": "rag/datasource:primary", "value": source.model_dump_json()})
    marker = {"_id": "redis-to-mongo", "phase": phase, "digest": "test-digest"}
    run = {"_id": "redis-to-mongo", "snapshot_id": "retained-snapshot"}
    snapshot = {"_id": "retained-snapshot", "filename": "legacy-rag-state.json"}
    chunk = {"_id": "retained-chunk", "files_id": snapshot["_id"], "n": 0, "data": b"test-snapshot"}
    await storage.db.rag_migration_state.insert_one(marker)
    await storage.db.rag_migration_runs.insert_one(run)
    await storage.db["rag_migration_snapshots.files"].insert_one(snapshot)
    await storage.db["rag_migration_snapshots.chunks"].insert_one(chunk)
    jobs = JobManager(storage=storage)
    await jobs.upsert_job("primary-job", datasource_id="primary", status=JobStatus.PENDING)
    payload = json.dumps({"job_id": "primary-job", "ingestor_id": "example:primary"})
    await storage.db.rag_commands.insert_one({
      "_id": "legacy-command", "queue": "example", "job_id": "primary-job", "payload": payload,
      "state": "queued", "created_at": utcnow(),
    })

    await storage.setup()

    assert await MetadataStorage(storage).get_datasource_info("primary") == source
    assert (await jobs.get_job("primary-job")).status == JobStatus.PENDING
    command = await storage.claim_command("example")
    assert command["_id"] == "legacy-command" and command["payload"] == payload
    assert await storage.db.rag_migration_state.find_one({"_id": marker["_id"]}) == marker
    assert await storage.db.rag_migration_runs.find_one({"_id": run["_id"]}) == run
    assert await storage.db["rag_migration_snapshots.files"].find_one({"_id": snapshot["_id"]}) == snapshot
    assert await storage.db["rag_migration_snapshots.chunks"].find_one({"_id": chunk["_id"]}) == chunk

  asyncio.run(isolated(scenario, setup=False))


def test_setup_accepts_unmigrated_live_database() -> None:
  async def scenario(storage: MongoStorage) -> None:
    marker = {"_id": "redis-to-mongo", "phase": "live"}
    await storage.db.rag_migration_state.insert_one(marker)
    await storage.setup()
    assert await storage.db.rag_migration_state.find_one({}) == marker

  asyncio.run(isolated(scenario, setup=False))


@pytest.mark.parametrize("phase", ["importing", "imported"])
def test_setup_requires_verified_migration_when_prior_import_is_unfinished(phase: str) -> None:
  async def scenario(storage: MongoStorage) -> None:
    marker = {"_id": "redis-to-mongo", "phase": phase, "digest": "test-digest"}
    await storage.db.rag_migration_state.insert_one(marker)
    record = {"_id": "rag/datasource:primary", "value": "partial-import-data"}
    await storage.db.rag_datasources.insert_one(record)

    with pytest.raises(RuntimeError, match=r"verify the RAG Redis migration on 1\.6\.x"):
      await storage.setup()
    assert await storage.db.rag_migration_state.find_one({"_id": marker["_id"]}) == marker
    assert await storage.db.rag_datasources.find_one({"_id": record["_id"]}) == record
    assert "rag_jobs" not in await storage.db.list_collection_names()

  asyncio.run(isolated(scenario, setup=False))


@pytest.mark.parametrize("live_marker", [False, True])
def test_setup_requires_completed_migration_when_prior_run_interrupted_during_snapshot(live_marker: bool, monkeypatch) -> None:
  monkeypatch.setenv("RAG_INITIALIZE_MONGODB", "true")

  async def scenario(storage: MongoStorage) -> None:
    run = {"_id": "redis-to-mongo", "stage": "snapshot", "snapshot_id": "retained-snapshot"}
    await storage.db.rag_migration_runs.insert_one(run)
    marker = {"_id": "redis-to-mongo", "phase": "live"} if live_marker else None
    if marker:
      await storage.db.rag_migration_state.insert_one(marker)
    snapshot = {"_id": "retained-snapshot", "filename": "legacy-rag-state.json"}
    await storage.db["rag_migration_snapshots.files"].insert_one(snapshot)

    with pytest.raises(RuntimeError, match=r"verify the RAG Redis migration on 1\.6\.x"):
      await storage.setup()
    assert await storage.db.rag_migration_state.find_one({}) == marker
    assert await storage.db.rag_migration_runs.find_one({"_id": run["_id"]}) == run
    assert await storage.db["rag_migration_snapshots.files"].find_one({"_id": snapshot["_id"]}) == snapshot
    assert "rag_jobs" not in await storage.db.list_collection_names()

  asyncio.run(isolated(scenario, setup=False))


def test_expired_jobs_and_previews_stay_invisible_before_ttl_cleanup() -> None:
  async def scenario(storage: MongoStorage) -> None:
    jobs = JobManager(storage=storage)
    await jobs.upsert_job("primary", datasource_id="primary", status=JobStatus.PENDING)
    await storage.publish_preview("primary", "{}")
    for collection in (storage.db.rag_jobs, storage.db.rag_previews):
      await collection.drop_index("expires_at_1")
      await collection.update_one({"_id": "primary"}, {"$set": {"expires_at": utcnow() - timedelta(seconds=1)}})
    assert await jobs.get_job("primary") is None
    assert not await jobs.upsert_job("primary", status=JobStatus.IN_PROGRESS)
    assert await storage.wait_preview("primary", 0.01) is None

  asyncio.run(isolated(scenario))


def test_expired_hash_and_list_are_recreated_before_ttl_cleanup():
  async def scenario(storage):
    expired = utcnow() - timedelta(seconds=1)
    key = "graph_relation_heuristics:primary"
    await storage.hincrby(key, "total_matches", 10)
    await storage.collection(key).update_one({"_id": key}, {"$set": {"expires_at": expired}})
    assert await storage.hincrby(key, "total_matches", 1) == 1
    assert (await storage.hgetall(key))["total_matches"] == 1
    await storage.rpush(key + ":examples", "expired")
    await storage.db.rag_ontology_examples.update_many({}, {"$set": {"expires_at": expired}})
    await storage.rpush(key + ":examples", "current")
    assert await storage.lrange(key + ":examples", 0, -1) == ["current"]
  asyncio.run(isolated(scenario))


def test_ontology_batches_keep_numeric_sums_and_bounded_ordered_examples():
  async def scenario(storage):
    key = "graph_relation_heuristics:primary"
    batch = storage.pipeline()
    for index in range(25):
      batch.hincrby(key, "total_matches", 1)
      batch.hincrbyfloat(key, "quality_sum", 0.5)
      batch.hset(key, mapping={"entity_a_type": "example"})
      batch.rpush(key + ":examples", str(index))
      batch.ltrim(key + ":examples", 0, 19)
    await batch.execute()
    read = storage.pipeline()
    read.hgetall(key)
    read.lrange(key + ":examples", 0, -1)
    values, examples = await read.execute()
    assert values["total_matches"] == 25 and values["quality_sum"] == 12.5
    assert examples == [str(index) for index in range(20)]
    assert await storage.db.rag_ontology_examples.count_documents({}) == 20
  asyncio.run(isolated(scenario))


@pytest.mark.parametrize("start,stop,expected", [
  (-2, -1, ["c", "d"]), (0, -2, ["a", "b", "c"]), (-100, 100, ["a", "b", "c", "d"]),
  (0, -100, []), (3, 1, []), (100, 200, []), (-3, -2, ["b", "c"]),
])
def test_ltrim_redis_inclusive_negative_indices(start: int, stop: int, expected: list[str]) -> None:
  async def scenario(storage: MongoStorage) -> None:
    for value in ["a", "b", "c", "d"]:
      await storage.rpush("graph_relation_heuristics:primary:examples", value)
    await storage.ltrim("graph_relation_heuristics:primary:examples", start, stop)
    assert await storage.lrange("graph_relation_heuristics:primary:examples", 0, -1) == expected
  asyncio.run(isolated(scenario))


def test_ltrim_preserves_examples_appended_after_read(monkeypatch: pytest.MonkeyPatch) -> None:
  async def scenario(storage: MongoStorage) -> None:
    key = "graph_relation_heuristics:primary:examples"
    await storage.rpush(key, "keep", "trim")
    collection_type = type(storage.db.rag_ontology_examples)
    delete_many = collection_type.delete_many

    async def append_before_delete(collection: AsyncCollection, query: dict) -> DeleteResult:
      await collection.insert_one({"key": key, "sequence": 3, "value": "later"})
      return await delete_many(collection, query)

    with monkeypatch.context() as patches:
      patches.setattr(collection_type, "delete_many", append_before_delete)
      await storage.ltrim(key, 0, 0)
    assert await storage.lrange(key, 0, -1) == ["keep", "later"]

  asyncio.run(isolated(scenario))


def test_ensure_setup_initializes_indexes_once() -> None:
  async def scenario(storage: MongoStorage) -> None:
    fresh = MongoStorage(storage.db)
    assert not fresh._setup_complete
    await fresh.ensure_setup()
    assert fresh._setup_complete
    await fresh.ensure_setup()
    indexes = await fresh.db.rag_ontology_examples.index_information()
    assert "expires_at_1" in indexes
  asyncio.run(isolated(scenario))


@pytest.mark.parametrize("pause_again", [False, True])
def test_drain_rejects_status_spanning_a_resume(monkeypatch: pytest.MonkeyPatch, pause_again: bool) -> None:
  async def scenario(storage: MongoStorage) -> None:
    replica = MongoStorage(storage.db)
    await storage.set_paused(True, "primary")
    original_pause = (await storage.maintenance_status())["pause_id"]
    count = AsyncCollection.count_documents

    async def resume_before_last_count(collection: AsyncCollection, query: dict[str, Any], **kwargs: Any) -> int:
      if collection.name == "rag_commands" and query.get("state") == "queued":
        resumed = await replica.set_paused(False, "secondary", original_pause)
        assert resumed
        # A new writer arrives after the status reader counted active leases.
        claim = await replica.acquire_datasource("example")
        assert claim
        if pause_again:
          await replica.set_paused(True, "secondary")
      return await count(collection, query, **kwargs)

    with monkeypatch.context() as patch:
      patch.setattr(AsyncCollection, "count_documents", resume_before_last_count)
      with pytest.raises(MaintenancePauseChangedError):
        await storage.maintenance_status()
    current = await storage.maintenance_status()
    assert current["paused"] is pause_again
    if pause_again:
      assert current["pause_id"] != original_pause
      assert current["claims"] == 1
  asyncio.run(isolated(scenario))


def test_pause_preserves_existing_leases_and_queues_across_replicas() -> None:
  async def scenario(storage: MongoStorage) -> None:
    replica = MongoStorage(storage.db)
    await storage.enqueue("primary", "{}")
    await storage.db.rag_jobs.insert_one({"_id": "stale", "status": "pending", "created_at": 0})
    jobs = JobManager(storage=storage)
    claim = await storage.acquire_datasource("existing")
    async with storage.admit_writer() as admitted:
      assert admitted and claim
      assert await replica.set_paused(True, "admin")
      pause_id = (await storage.maintenance_status())["pause_id"]
      assert not await replica.set_paused(True, "secondary")
      assert await storage.maintenance_status() == {
        "paused": True, "pause_id": pause_id, "claims": 1, "writers": 1, "commands": 0, "jobs": 0, "queued": 1,
      }
      await storage.db.rag_jobs.insert_one({"_id": "abandoned", "status": "pending", "claim_until": utcnow() - timedelta(seconds=1)})
      assert (await storage.maintenance_status())["jobs"] == 1
      await replica.recover_interrupted()
      assert (await storage.maintenance_status())["jobs"] == 0
      assert not await jobs.fail_stale_pending_job("stale")
      assert await storage.acquire_datasource("new") is None
      assert await storage.claim_command("primary") is None
      assert await storage.renew(claim)
      await storage.release_datasource(claim)
    assert (await replica.maintenance_status())["writers"] == 0
    assert (await replica.maintenance_status())["claims"] == 0
    assert not await replica.set_paused(False, "admin")
    assert await replica.set_paused(False, "admin", pause_id)
    assert await storage.set_paused(True, "secondary")
    assert not await replica.set_paused(False, "admin", pause_id)
    newer = await storage.maintenance_status()
    assert newer["paused"] and newer["pause_id"] != pause_id
    assert await replica.set_paused(False, "admin", newer["pause_id"])
    assert await jobs.fail_stale_pending_job("stale")
    assert await storage.claim_command("primary")

  asyncio.run(isolated(scenario))
