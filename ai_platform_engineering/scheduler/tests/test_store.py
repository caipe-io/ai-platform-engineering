from datetime import datetime, timedelta, timezone

import mongomock
import pytest

from caipe_scheduler.store import ScheduleStore


class _FakeCursor(list):
  def sort(self, *_args, **_kwargs):
    return self


class _FakeCollection:
  def __init__(self):
    self.last_query = None
    self.last_update = None

  def find(self, query):
    self.last_query = query
    return _FakeCursor()

  def update_one(self, query, update):
    self.last_query = query
    self.last_update = update


def test_list_filters_by_owner_and_agent():
  store = ScheduleStore.__new__(ScheduleStore)
  store._col = _FakeCollection()

  store.list(
    owner_sub="keycloak-user-id",
    owner_user_id="operator@example.com",
    agent_id="agent-weekly-report",
  )

  assert store._col.last_query == {
    "execution_backend": {"$ne": "autonomous"},
    "$or": [
      {"owner_sub": "keycloak-user-id"},
      {
        "owner_sub": {"$exists": False},
        "owner_user_id": "operator@example.com",
      },
    ],
    "agent_id": "agent-weekly-report",
  }


def test_list_ignores_empty_optional_filters():
  store = ScheduleStore.__new__(ScheduleStore)
  store._col = _FakeCollection()

  store.list(owner_user_id="", agent_id=None)

  assert store._col.last_query == {"execution_backend": {"$ne": "autonomous"}}


def test_record_change_event_caps_embedded_history():
  store = ScheduleStore.__new__(ScheduleStore)
  store._col = _FakeCollection()
  event = {"event_id": "evt_1", "event_type": "runner_image_reconciled"}

  store.record_change_event("schedule-1", event)

  assert store._col.last_query == {"schedule_id": "schedule-1", "execution_backend": {"$ne": "autonomous"}}
  assert store._col.last_update == {
    "$push": {
      "events": {
        "$each": [event],
        "$slice": -50,
      }
    }
  }


def _stateful_store() -> ScheduleStore:
  store = ScheduleStore.__new__(ScheduleStore)
  database = mongomock.MongoClient(tz_aware=True).test
  store._col = database.schedules
  store._one_off_runs = database.one_offs
  return store


def test_migrated_schedule_is_hidden_and_cannot_be_changed() -> None:
  store = _stateful_store()
  store.insert({"schedule_id": "example", "owner_sub": "owner", "owner_user_id": "owner@example.com"})
  store._col.update_one({"schedule_id": "example"}, {"$set": {"execution_backend": "autonomous"}})
  before = store._col.find_one({"schedule_id": "example"})

  assert store.get("example") is None
  assert store.get_for_owner("example", owner_sub="owner", owner_user_id="owner@example.com") is None
  assert store.count_for_owner("owner", "owner@example.com") == 0
  assert store.list() == []
  assert store.patch("example", {"enabled": True}) is None
  delete_result = store.delete("example")
  assert delete_result == 0
  store.record_change_event("example", {"event_type": "changed"})
  store.set_cronjob_name("example", "replacement")
  store.record_run("example", status="ok")
  assert store._col.find_one({"schedule_id": "example"}) == before


def test_patch_cannot_cross_a_migration_fence_after_read(monkeypatch: pytest.MonkeyPatch) -> None:
  store = _stateful_store()
  store.insert({"schedule_id": "example", "enabled": False})
  original_get = store.get

  def fence_after_read(schedule_id: str) -> dict | None:
    doc = original_get(schedule_id)
    store._col.update_one({"schedule_id": schedule_id}, {"$set": {"execution_backend": "autonomous"}})
    return doc

  monkeypatch.setattr(store, "get", fence_after_read)
  assert store.patch("example", {"enabled": True}) is None
  saved = store._col.find_one({"schedule_id": "example"})
  assert saved["enabled"] is False and saved["version"] == 1
  assert saved["versions"] == []


def test_migrated_one_offs_are_not_claimed_or_rewritten() -> None:
  store = _stateful_store()
  store.insert({"schedule_id": "example"})
  now = datetime.now(timezone.utc)
  store._one_off_runs.insert_many([
    {"one_off_run_id": "migrated", "schedule_id": "example", "status": "pending",
     "run_at": now - timedelta(minutes=2), "execution_backend": "autonomous"},
    {"one_off_run_id": "legacy", "schedule_id": "example", "status": "pending",
     "run_at": now - timedelta(minutes=1)},
  ])
  before = store._one_off_runs.find_one({"one_off_run_id": "migrated"})
  assert store.get_one_off_run("migrated") is None
  assert [row["one_off_run_id"] for row in store.list_one_off_runs("example")] == ["legacy"]
  assert store.next_pending_one_off_run_at() > before["run_at"]
  assert [row["one_off_run_id"] for row in store.claim_due_one_off_runs(limit=10, claim_timeout_seconds=60)] == ["legacy"]
  store.mark_one_off_fired("migrated", job_name="replacement")
  store.mark_one_off_failed("migrated", error="replacement")
  store.record_one_off_run("migrated", status="ok")
  store.cancel_one_off_runs_for_schedule("example")
  assert store._one_off_runs.find_one({"one_off_run_id": "migrated"}) == before


def test_parent_fence_blocks_unmarked_one_offs() -> None:
  store = _stateful_store()
  store.insert({"schedule_id": "example", "execution_backend": "autonomous"})
  store._one_off_runs.insert_one({"one_off_run_id": "legacy", "schedule_id": "example",
                                "status": "pending", "run_at": datetime.now(timezone.utc) - timedelta(minutes=1)})
  assert store.list_one_off_runs("example") == []
  assert store.get_one_off_run("legacy") is None
  assert store.claim_due_one_off_runs(limit=10, claim_timeout_seconds=60) == []
  with pytest.raises(ValueError, match="Parent schedule is unavailable"):
    store.create_one_off_run({"one_off_run_id": "new", "schedule_id": "example"})
  assert store._one_off_runs.count_documents({}) == 1


def test_deleted_parent_requests_do_not_block_later_work() -> None:
  store = _stateful_store()
  now = datetime.now(timezone.utc).replace(microsecond=0)
  store.insert({"schedule_id": "valid"})
  store.insert({"schedule_id": "migrated", "execution_backend": "autonomous"})
  store._one_off_runs.insert_many([
    {"one_off_run_id": "deleted", "schedule_id": "deleted", "status": "pending", "run_at": now - timedelta(minutes=3)},
    {"one_off_run_id": "migrated", "schedule_id": "migrated", "status": "pending", "run_at": now - timedelta(minutes=2)},
    {"one_off_run_id": "valid", "schedule_id": "valid", "status": "pending", "run_at": now - timedelta(minutes=1)},
    {"one_off_run_id": "fenced-deleted", "schedule_id": "deleted", "status": "pending", "run_at": now,
     "execution_backend": "autonomous"},
  ])
  migrated = store._one_off_runs.find_one({"one_off_run_id": "migrated"})
  fenced = store._one_off_runs.find_one({"one_off_run_id": "fenced-deleted"})
  assert store.next_pending_one_off_run_at() == now - timedelta(minutes=1)

  claimed = store.claim_due_one_off_runs(limit=1, claim_timeout_seconds=60)

  assert [row["one_off_run_id"] for row in claimed] == ["valid"]
  assert store._one_off_runs.find_one({"one_off_run_id": "deleted"})["status"] == "failed"
  assert store._one_off_runs.find_one({"one_off_run_id": "migrated"}) == migrated
  assert store._one_off_runs.find_one({"one_off_run_id": "fenced-deleted"}) == fenced
  assert store.next_pending_one_off_run_at() is None


def test_migrated_claim_is_not_reset_for_legacy_retry() -> None:
  store = _stateful_store()
  store.insert({"schedule_id": "example"})
  store._one_off_runs.insert_one({"one_off_run_id": "migrated", "schedule_id": "example",
                                "status": "claimed", "claimed_at": datetime.now(timezone.utc) - timedelta(hours=1),
                                "execution_backend": "autonomous"})
  before = store._one_off_runs.find_one({})
  assert store.claim_due_one_off_runs(limit=10, claim_timeout_seconds=60) == []
  assert store._one_off_runs.find_one({}) == before


def test_one_off_cannot_be_claimed_after_migration_marks_it(monkeypatch: pytest.MonkeyPatch) -> None:
  store = _stateful_store()
  store.insert({"schedule_id": "example"})
  store._one_off_runs.insert_one({"one_off_run_id": "legacy", "schedule_id": "example",
                                "status": "pending", "run_at": datetime.now(timezone.utc) - timedelta(minutes=1)})
  original_get = store.get

  def migrate_after_parent_read(schedule_id: str) -> dict | None:
    doc = original_get(schedule_id)
    store._one_off_runs.update_one({"schedule_id": schedule_id}, {"$set": {"execution_backend": "autonomous"}})
    return doc

  monkeypatch.setattr(store, "get", migrate_after_parent_read)
  assert store.claim_due_one_off_runs(limit=10, claim_timeout_seconds=60) == []
  assert store._one_off_runs.find_one({})["status"] == "pending"
