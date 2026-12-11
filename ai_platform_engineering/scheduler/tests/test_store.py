from unittest.mock import Mock

import pytest

from caipe_scheduler.store import ScheduleMutationConflict, ScheduleStore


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

  assert store._col.last_query == {}


def test_record_change_event_caps_embedded_history():
  store = ScheduleStore.__new__(ScheduleStore)
  store._col = _FakeCollection()
  event = {"event_id": "evt_1", "event_type": "runner_image_reconciled"}

  store.record_change_event("schedule-1", event)

  assert store._col.last_query == {"schedule_id": "schedule-1"}
  assert store._col.last_update == {
    "$push": {
      "events": {
        "$each": [event],
        "$slice": -50,
      }
    }
  }


def test_mutation_lock_releases_only_its_token_on_failure() -> None:
  store = ScheduleStore.__new__(ScheduleStore)
  store._col = Mock()
  store._col.update_one.side_effect = [Mock(modified_count=1), Mock(modified_count=1)]
  with pytest.raises(ValueError, match="Test failure"):
    with store.mutation_lock("schedule-1") as token:
      raise ValueError("Test failure")

  acquire, release = store._col.update_one.call_args_list
  assert acquire.args[0]["$or"][0] == {"mutation_lock_expires_at": {"$exists": False}}
  assert acquire.args[1]["$set"]["mutation_lock_id"] == token
  assert release.args[0] == {"schedule_id": "schedule-1", "mutation_lock_id": token}
  assert release.args[1] == {"$unset": {"mutation_lock_id": "", "mutation_lock_expires_at": ""}}


def test_mutation_lock_rejects_contention() -> None:
  store = ScheduleStore.__new__(ScheduleStore)
  store._col = Mock()
  store._col.update_one.return_value = Mock(modified_count=0)
  with pytest.raises(ScheduleMutationConflict), store.mutation_lock("schedule-1"):
    pytest.fail("Contended lock was acquired")
  store._col.update_one.assert_called_once()
