"""Administrative migration of retained legacy Redis state into RAG MongoDB."""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
from datetime import timedelta
from typing import Any
from uuid import uuid4

from bson import ObjectId
from gridfs import AsyncGridFSBucket
from gridfs.errors import GridFSError, NoFile
from pymongo import ReturnDocument
from pymongo.errors import DuplicateKeyError, PyMongoError

from common.migrations.redis_to_mongo import Redis, import_snapshot, snapshot_digest, snapshot_redis, verify_snapshot
from common.mongo_storage import MongoStorage, utcnow

REDIS_MIGRATION_PATH = "/v1/admin/migrations/redis-to-mongo"
MIGRATION_ID = "redis-to-mongo"
IMPORT_SOURCE = "admin_ui"
LEASE_SECONDS = 120
FREEZE_SECONDS = 1800
logger = logging.getLogger(__name__)


class MigrationFailure(RuntimeError):
  """Report an allowlisted failure without returning backend details."""


class StopRequested(Exception):
  """Stop at a safe checkpoint while keeping the snapshot and write gate."""


def event(name: str) -> dict:
  return {"$push": {"activity": {"$each": [{"name": name, "at": utcnow().isoformat()}], "$slice": -16}}}


class RedisMigration:
  """Coordinate the one cutover for this database across RAG server workers."""

  def __init__(self, storage: MongoStorage) -> None:
    self.storage = storage
    self.runs = storage.db.rag_migration_runs
    self.states = storage.db.rag_migration_state
    self.tasks: set[asyncio.Task[None]] = set()

  async def status(self, *, run: dict[str, Any] | None = None) -> dict[str, Any]:
    writes_paused = os.getenv("RAG_WRITES_PAUSED", "").lower() == "true"
    result: dict[str, Any] = {"writes_paused": writes_paused}
    migration = await self.states.find_one({"_id": MIGRATION_ID}) or {}
    phase = migration.get("phase")
    if phase in {"verified", "live"}:
      if not migration.get("digest"):
        return {**result, "state": "not_needed"}
      result["state"] = phase
      if migration.get("import_source") == IMPORT_SOURCE:
        history = await self.runs.find_one({"_id": MIGRATION_ID}, {"activity": 1})
        result["activity"] = (history or {}).get("activity", [])
      if "verified_records" in migration:
        result["verified_records"] = migration["verified_records"]
      if "verified_at" in migration:
        result["verified_at"] = migration["verified_at"].isoformat()
      return result
    if os.getenv("RAG_REDIS_MIGRATION_ENABLED", "").lower() != "true":
      return {**result, "state": "unconfigured", "reason": "migration_disabled"}
    if not os.getenv("RAG_LEGACY_REDIS_URL") or Redis is None:
      return {**result, "state": "unconfigured", "reason": "source_unconfigured"}
    if not writes_paused:
      return {**result, "state": "blocked", "reason": "writes_not_paused"}

    if run is None:
      run = await self.runs.find_one({"_id": MIGRATION_ID}) or {}
    if phase in {"importing", "imported"}:
      if migration.get("import_source") != IMPORT_SOURCE or not run.get("snapshot_id"):
        return {**result, "state": "blocked", "reason": "external_snapshot_required"}
      if run.get("failure_code") == "snapshot_unavailable":
        return {**result, "state": "blocked", "reason": "snapshot_unavailable"}
    for key in ("progress", "activity", "scanned"):
      if key in run:
        result[key] = run[key]
    result["drained"] = bool(run.get("drain_digest") or run.get("snapshot_id"))
    if result["drained"]:
      # Older sealed snapshots predate run IDs. Never expose their GridFS IDs.
      result["drain_id"] = run.get("run_id") or hashlib.sha256(str(run["snapshot_id"]).encode()).hexdigest()[:32]
    if "stage" in run:
      result["stage"] = run["stage"]
    deadline = run.get("lease_until")
    if deadline:
      if deadline > utcnow():
        return {**result, "state": "running", "run_id": run.get("run_id"), "stopping": bool(run.get("stop_requested"))}
      return {**result, "state": "failed", "failure_code": "interrupted"}
    if run.get("stopped"):
      return {**result, "state": "stopped", "run_id": run.get("run_id")}
    if "active_jobs" in run:
      result["active_jobs"] = run["active_jobs"]
    if "failure_code" in run:
      return {**result, "state": "failed", "failure_code": run["failure_code"]}
    return {**result, "state": "ready"}

  async def stop(self, run_id: str, actor: str) -> dict[str, Any]:
    # A stale browser must never stop a newer run after a lease takeover.
    await self.runs.update_one(
      {"_id": MIGRATION_ID, "run_id": run_id, "lease_until": {"$gt": utcnow()}, "stop_requested": {"$ne": True}},
      {"$set": {"stop_requested": True, "stop_actor": actor}, **event("stopping")},
    )
    return await self.status()

  async def start(self, actor: str, *, drain: bool = False, drain_id: str | None = None) -> dict[str, Any]:
    previous = await self.runs.find_one({"_id": MIGRATION_ID}) or {}
    result = await self.status(run=previous)
    if result["state"] not in {"ready", "failed", "stopped"}:
      return result
    if drain and previous.get("snapshot_id"):
      return result
    if not drain and (not result["drained"] or drain_id != result["drain_id"]):
      return result
    now = utcnow()
    # Match the reviewed generation atomically with taking the lease. Two
    # administrators may have completed distinct drains of the same source.
    query = {"_id": MIGRATION_ID, "run_id": previous.get("run_id"), "snapshot_id": previous.get("snapshot_id"),
             "$or": [{"lease_until": {"$exists": False}}, {"lease_until": {"$lte": now}}, {"stopped": True}]}
    token = uuid4().hex
    run_id = uuid4().hex
    unset = {key: "" for key in ("failure_code", "active_jobs", "stopped", "stop_requested", "stop_actor", "scanned", "finished_at")}
    if drain:
      unset["drain_digest"] = ""
    stage = "drain" if drain else "snapshot"
    try:
      run = await self.runs.find_one_and_update(
        query,
        {"$set": {"run_id": run_id, "owner": token, "lease_until": now + timedelta(seconds=LEASE_SECONDS), "actor_subject": actor, "started_at": now, "stage": stage},
         "$setOnInsert": {"created_at": now}, "$unset": unset, **event(stage)},
        upsert=not previous and drain, return_document=ReturnDocument.AFTER,
      )
    except DuplicateKeyError:
      return await self.status()
    if run is None:
      return await self.status()
    task = asyncio.create_task(self._run(run), name="rag-redis-migration")
    self.tasks.add(task)
    task.add_done_callback(self.tasks.discard)
    return {"state": "running", "writes_paused": True, "stage": stage, "run_id": run_id}

  async def close(self) -> None:
    for task in self.tasks:
      task.cancel()
    await asyncio.gather(*self.tasks, return_exceptions=True)

  async def _update(self, token: str, **fields: Any) -> None:
    now = utcnow()
    query = {"_id": MIGRATION_ID, "owner": token, "lease_until": {"$gt": now}}
    if fields:
      update = {"$set": fields}
      if "stage" in fields:
        update.update(event(fields["stage"]))
      current = (await self.runs.update_one(query, update)).matched_count == 1
    else:
      current = await self.runs.find_one(query, {"stop_requested": 1})
      if current and current.get("stop_requested"):
        raise StopRequested()
    if not current:
      raise MigrationFailure("interrupted")

  async def _read_legacy(self, token: str) -> list[dict[str, Any]]:
    legacy = None
    pause_requested = False
    try:
      legacy = Redis.from_url(os.environ["RAG_LEGACY_REDIS_URL"], decode_responses=True, socket_connect_timeout=5, socket_timeout=15)
      # A pause affects the entire Redis instance. Reject connected producers first.
      if len(await legacy.client_list(_type="normal")) != 1:
        raise MigrationFailure("legacy_clients_connected")
      start = asyncio.get_running_loop().time()
      pause_requested = True
      await legacy.execute_command("CLIENT", "PAUSE", FREEZE_SECONDS * 1000, "WRITE")
      if len(await legacy.client_list(_type="normal")) != 1:
        raise MigrationFailure("legacy_clients_connected")

      async def on_scan(scanned: int) -> None:
        await self._update(token)
        await self._update(token, scanned=scanned)

      records = await snapshot_redis(legacy, on_scan=on_scan)
      await on_scan(len(records))
      if len(await legacy.client_list(_type="normal")) != 1:
        raise MigrationFailure("legacy_clients_connected")
      if asyncio.get_running_loop().time() - start >= FREEZE_SECONDS:
        raise MigrationFailure("legacy_source_unavailable")
    except ValueError as error:
      raise MigrationFailure("snapshot_invalid") from error
    except (MigrationFailure, StopRequested):
      raise
    except Exception as error:
      raise MigrationFailure("legacy_source_unavailable") from error
    finally:
      if legacy is not None:
        try:
          if pause_requested:
            release = asyncio.create_task(legacy.execute_command("CLIENT", "UNPAUSE"))
            try:
              await asyncio.shield(release)
            except asyncio.CancelledError:
              await release
              raise
        except Exception as error:
          logger.warning("Could not release legacy RAG Redis write pause (%s)", type(error).__name__)
          raise MigrationFailure("legacy_unpause_failed") from error
        finally:
          await legacy.aclose()
    if not records:
      raise MigrationFailure("legacy_source_empty")
    active = sum(1 for item in records if item["key"].startswith("job:") and item["type"] == "hash" and item["value"].get("status") == "in_progress")
    if active:
      await self._update(token, active_jobs=active)
      raise MigrationFailure("active_legacy_jobs")
    return records

  async def _snapshot(self, run: dict[str, Any], staged: bool) -> list[dict[str, Any]]:
    token = run["owner"]
    snapshot_id = run.get("snapshot_id")
    snapshots = AsyncGridFSBucket(self.storage.db, bucket_name="rag_migration_snapshots")
    if snapshot_id:
      try:
        async with await snapshots.open_download_stream(snapshot_id) as snapshot:
          payload = await snapshot.read()
          if hashlib.sha256(payload).hexdigest() != snapshot.metadata.get("digest"):
            raise MigrationFailure("snapshot_unavailable")
          return await asyncio.to_thread(json.loads, payload)
      except NoFile:
        if staged:
          raise MigrationFailure("snapshot_unavailable") from None
        # A previous attempt stopped before GridFS sealed its upload. The
        # recorded id also identifies its partial chunks for bounded cleanup.
        try:
          await snapshots.delete(snapshot_id)
        except NoFile:
        # GridFS removes orphaned chunks even when the file record is absent.
          pass
      except (GridFSError, ValueError) as error:
        raise MigrationFailure("snapshot_unavailable") from error
    if staged:
      raise MigrationFailure("snapshot_unavailable")

    await self._update(token)
    try:
      records = await self._read_legacy(token)
      if snapshot_digest(records) != run.get("drain_digest"):
        raise MigrationFailure("source_changed")
    except MigrationFailure:
      await self._update(token, drain_digest=None, snapshot_id=None)
      raise
    payload = await asyncio.to_thread(lambda: json.dumps(records, sort_keys=True, separators=(",", ":")).encode())
    snapshot_id = ObjectId()
    await self._update(token, snapshot_id=snapshot_id)
    await snapshots.upload_from_stream_with_id(
      snapshot_id, "legacy-rag-state.json", payload, metadata={"digest": hashlib.sha256(payload).hexdigest()}
    )
    return records

  async def _run(self, run: dict[str, Any]) -> None:
    token = run["owner"]
    stage = run["stage"]
    failure = None
    stopped = False
    last_report = 0.0

    async def report(done: int, total: int, entries: int, size: int) -> None:
      nonlocal last_report
      now = asyncio.get_running_loop().time()
      if size:
        await check_owner()
      if done == total or now - last_report >= 0.5:
        await self._update(token, progress={"completed": done, "total": total, "entries": entries, "size": size})
        last_report = now
    owner = asyncio.current_task()
    assert owner is not None

    async def renew() -> None:
      try:
        while True:
          await asyncio.sleep(LEASE_SECONDS / 3)
          await self._update(token, lease_until=utcnow() + timedelta(seconds=LEASE_SECONDS))
      except (MigrationFailure, PyMongoError):
        owner.cancel()

    async def check_owner() -> None:
      await self._update(token)

    heartbeat = asyncio.create_task(renew())
    try:
      migration = await self.states.find_one({"_id": MIGRATION_ID}) or {}
      phase = migration.get("phase")
      if phase in {"verified", "live"}:
        return
      if migration and migration.get("import_source") != IMPORT_SOURCE:
        raise MigrationFailure("destination_unavailable")
      if stage == "drain":
        if run.get("snapshot_id") or migration:
          raise MigrationFailure("destination_unavailable")
        records = await self._read_legacy(token)
        await check_owner()
        await self._update(token, drain_digest=snapshot_digest(records))
        return
      records = await self._snapshot(run, bool(migration))
      await check_owner()
      if phase != "imported":
        stage = "import"
        await self._update(token, stage=stage)
        try:
          checkpoint = run.get("progress", {}).get("completed", 0) if phase == "importing" else 0
          await import_snapshot(self.storage, records, import_source=IMPORT_SOURCE, check_owner=check_owner, progress=report, resume_after=checkpoint)
        except ValueError as error:
          raise MigrationFailure("destination_unavailable") from error
      async def report_verification(scanned: int) -> None:
        await check_owner()
        await self._update(token, scanned=scanned)

      stage = "verify"
      await check_owner()
      await self._update(token, stage=stage, scanned=0)
      try:
        await verify_snapshot(self.storage, records, import_source=IMPORT_SOURCE, check_owner=check_owner, on_scan=report_verification)
      except ValueError as error:
        raise MigrationFailure("verification_failed") from error
    except StopRequested:
      stopped = True
    except asyncio.CancelledError:
      failure = "interrupted"
      raise
    except MigrationFailure as error:
      failure = str(error)
    except Exception as error:
      logger.warning("RAG Redis migration failed at %s (%s)", stage, type(error).__name__)
      failure = "migration_failed"
    finally:
      heartbeat.cancel()
      await asyncio.gather(heartbeat, return_exceptions=True)
      fields = {"finished_at": utcnow(), "stopped": stopped}
      outcome = "stopped" if stopped else "failed" if failure else "drained" if stage == "drain" else "verified"
      if failure:
        fields["failure_code"] = failure
      unset = {"owner": ""}
      if stopped:
        # Older servers only acquire absent or expired date leases. A present
        # null fences their start path until a stop-aware worker resumes.
        fields["lease_until"] = None
      else:
        unset["lease_until"] = ""
      try:
        await self.runs.update_one({"_id": MIGRATION_ID, "owner": token}, {"$set": fields, "$unset": unset, **event(outcome)})
      except PyMongoError:
        logger.warning("RAG Redis migration lease release unavailable")
