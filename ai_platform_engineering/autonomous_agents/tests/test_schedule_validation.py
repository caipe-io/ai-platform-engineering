"""Tests for the configurable cron/interval frequency floor."""

from unittest.mock import Mock

import pytest

from autonomous_agents.models import CronTrigger, IntervalTrigger
from autonomous_agents.services import schedule_validation
from autonomous_agents.services.schedule_validation import validate_trigger_frequency


@pytest.mark.parametrize(
    "trigger",
    [
        CronTrigger(schedule="*/5 * * * *"),
        CronTrigger(schedule="0,59 0,23 * * *"),
        IntervalTrigger(minutes=29),
    ],
)
def test_rejects_triggers_faster_than_minimum(trigger) -> None:
    with pytest.raises(ValueError, match="configured minimum"):
        validate_trigger_frequency(trigger, minimum_seconds=1800)


@pytest.mark.parametrize(
    "trigger",
    [
        CronTrigger(schedule="*/30 * * * *"),
        CronTrigger(schedule="0 9 * * *"),
        IntervalTrigger(minutes=30),
        IntervalTrigger(hours=1, minutes=15),
    ],
)
def test_accepts_triggers_at_or_above_minimum(trigger) -> None:
    validate_trigger_frequency(trigger, minimum_seconds=1800)


def test_sparse_cron_does_not_false_positive_on_midnight_boundary() -> None:
    validate_trigger_frequency(
        CronTrigger(schedule="0,59 0,23 1 * *"),
        minimum_seconds=1800,
    )


def test_minimum_is_configurable() -> None:
    validate_trigger_frequency(IntervalTrigger(minutes=10), minimum_seconds=600)


@pytest.mark.parametrize("semantics", ["apscheduler", "unix"])
def test_rejects_elapsed_gap_shortened_by_timezone_transition(semantics: str) -> None:
    validate_trigger_frequency(CronTrigger(schedule="0,40 0,2 * * *", semantics=semantics), 1800)
    with pytest.raises(ValueError, match="configured minimum"):
        validate_trigger_frequency(
            CronTrigger(schedule="0,40 0,2 * * *", semantics=semantics, timezone="Europe/London"), 1800,
        )


def test_transition_validation_preserves_skipped_local_times_and_date_restrictions() -> None:
    for schedule in ["*/30 * * * *", "0,40 0,2 * * MON-FRI"]:
        validate_trigger_frequency(CronTrigger(schedule=schedule, semantics="unix", timezone="Europe/London"), 1800)
    with pytest.raises(ValueError, match="configured minimum"):
        validate_trigger_frequency(
            CronTrigger(schedule="40 1,2 * * *", semantics="unix", timezone="Australia/Lord_Howe"), 3600,
        )


def test_successful_cron_validation_is_cached_by_configuration(monkeypatch: pytest.MonkeyPatch) -> None:
    schedule_validation._validate_cron_configuration.cache_clear()
    calendar = Mock()
    unix_calendar = Mock()
    transitions = Mock()
    monkeypatch.setattr(schedule_validation, "_validate_cron_frequency", calendar)
    monkeypatch.setattr(schedule_validation, "_validate_unix_cron_frequency", unix_calendar)
    monkeypatch.setattr(schedule_validation, "_validate_timezone_gaps", transitions)
    try:
        trigger = CronTrigger(schedule="0,59 0,23 * * MON")
        validate_trigger_frequency(trigger, 1800)
        validate_trigger_frequency(trigger.model_copy(), 1800)
        calendar.assert_called_once()
        validate_trigger_frequency(trigger.model_copy(update={"timezone": "Europe/London"}), 1800)
        validate_trigger_frequency(trigger, 900)
        validate_trigger_frequency(trigger.model_copy(update={"semantics": "unix"}), 1800)
        assert calendar.call_count == 3
        unix_calendar.assert_called_once()
        assert transitions.call_count == 4
    finally:
        schedule_validation._validate_cron_configuration.cache_clear()


def test_failed_cron_validation_is_not_cached(monkeypatch: pytest.MonkeyPatch) -> None:
    schedule_validation._validate_cron_configuration.cache_clear()
    calendar = Mock(side_effect=ValueError("configured minimum"))
    monkeypatch.setattr(schedule_validation, "_validate_cron_frequency", calendar)
    for _ in range(2):
        with pytest.raises(ValueError, match="configured minimum"):
            validate_trigger_frequency(CronTrigger(schedule="*/5 * * * *"), 1800)
    assert calendar.call_count == 2
