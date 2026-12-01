from __future__ import annotations

import asyncio
import stat
from argparse import Namespace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from common.migrations.redis_to_mongo import require_drained_jobs, snapshot_redis, write_snapshot
from common.migrations import redis_to_mongo


def test_expiration_during_snapshot_cannot_resurrect_record():
  class Redis:
    type = AsyncMock(return_value="string")
    get = AsyncMock(return_value=None)
    pexpiretime = AsyncMock(return_value=-2)

    async def scan_iter(self, match):
      if match == "rag/*":
        yield "rag/ingestor:primary"

  assert asyncio.run(snapshot_redis(Redis())) == []


def test_snapshot_is_private_on_creation_and_atomic_replacement(tmp_path):
  target = tmp_path / "snapshot.json"
  write_snapshot(target, [{"key": "example", "value": "first"}])
  assert stat.S_IMODE(target.stat().st_mode) == 0o600
  write_snapshot(target, [{"key": "example", "value": "second"}])
  assert stat.S_IMODE(target.stat().st_mode) == 0o600
  assert "second" in target.read_text()


def test_snapshot_rejects_in_progress_jobs() -> None:
  records = [{"key": "job:primary", "type": "hash", "value": {"status": "in_progress"}, "expires_at": None}]
  with pytest.raises(ValueError, match="Drain active jobs"):
    require_drained_jobs(records)


@pytest.mark.parametrize("phase", ["importing", "imported"])
def test_reverse_export_rejects_unverified_destination_before_writing(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, phase: str) -> None:
  storage = AsyncMock()
  target = AsyncMock()
  snapshot = tmp_path / "rollback.json"
  storage.db.rag_migration_state.find_one.return_value = {"phase": phase}
  monkeypatch.setattr(redis_to_mongo, "MongoStorage", lambda: storage)
  monkeypatch.setattr(redis_to_mongo, "Redis", SimpleNamespace(from_url=lambda *args, **kwargs: target))

  with pytest.raises(ValueError, match="unverified RAG migration"):
    asyncio.run(redis_to_mongo.main(Namespace(mode="reverse-export", redis_url="redis://example.test", snapshot=snapshot)))
  assert not snapshot.exists()
  target.dbsize.assert_not_awaited()
  target.set.assert_not_awaited()
