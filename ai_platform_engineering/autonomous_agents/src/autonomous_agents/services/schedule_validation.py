"""Validation helpers for cron and interval trigger frequency."""

from datetime import datetime, timedelta, timezone
from functools import lru_cache
from zoneinfo import ZoneInfo

from apscheduler.triggers.cron import CronTrigger as APSCronTrigger
from croniter import CroniterBadDateError, croniter

from autonomous_agents.models import CronTrigger, IntervalTrigger
from autonomous_agents.services.unix_cron import UnixCronTrigger, validate_unix_cron_expression

_CRON_CYCLE_START = datetime(2000, 1, 1, tzinfo=timezone.utc)
_CRON_CYCLE_END = datetime(2400, 1, 1, tzinfo=timezone.utc)


@lru_cache(maxsize=128)
def _offset_transitions(timezone_name: str) -> tuple[datetime, ...]:
    """Find IANA offset changes over the calendar validation cycle.

    Check UTC days independently of scheduled dates, then locate each offset
    change to one second. The resulting small windows are shared by all
    expressions in the same timezone.
    """
    if timezone_name == "UTC":
        return ()
    zone = ZoneInfo(timezone_name)
    previous = _CRON_CYCLE_START
    offset = previous.astimezone(zone).utcoffset()
    transitions = []
    while previous < _CRON_CYCLE_END:
        current = min(previous + timedelta(days=1), _CRON_CYCLE_END)
        current_offset = current.astimezone(zone).utcoffset()
        if current_offset != offset:
            low, high = previous, current
            while high - low > timedelta(seconds=1):
                middle = low + (high - low) / 2
                if middle.astimezone(zone).utcoffset() == offset:
                    low = middle
                else:
                    high = middle
            transitions.append(high)
        previous, offset = current, current_offset
    return tuple(transitions)


def _validate_timezone_gaps(schedule: str, semantics: str, timezone_name: str, minimum_seconds: int) -> None:
    trigger = (
        UnixCronTrigger(schedule, timezone_name)
        if semantics == "unix"
        else APSCronTrigger.from_crontab(schedule, timezone=timezone_name)
    )
    # Away from offset transitions, elapsed gaps equal the already checked
    # wall-clock gaps. Any shorter pair crossing a transition has both fires
    # within minimum_seconds of it. Add a second for transition search precision.
    radius = timedelta(seconds=minimum_seconds + 1)
    for transition in _offset_transitions(timezone_name):
        previous = trigger.get_next_fire_time(None, transition - radius)
        while previous is not None and previous.astimezone(timezone.utc) <= transition + radius:
            previous_utc = previous.astimezone(timezone.utc)
            current = trigger.get_next_fire_time(previous, previous_utc + timedelta(microseconds=1))
            if current is None:
                break
            if (current.astimezone(timezone.utc) - previous_utc).total_seconds() < minimum_seconds:
                raise ValueError(
                    f"Cron schedule fires more frequently than the configured minimum of {minimum_seconds} seconds"
                )
            previous = current


@lru_cache(maxsize=1024)
def _validate_cron_configuration(schedule: str, semantics: str, timezone_name: str, minimum_seconds: int) -> None:
    if semantics == "unix":
        _validate_unix_cron_frequency(schedule, minimum_seconds)
    else:
        _validate_cron_frequency(schedule, minimum_seconds)
    _validate_timezone_gaps(schedule, semantics, timezone_name, minimum_seconds)


def _validate_unix_cron_frequency(schedule: str, minimum_seconds: int) -> None:
    fields = schedule.split()
    validate_unix_cron_expression(schedule)
    times = []
    cursor = croniter(f"{fields[0]} {fields[1]} * * *", _CRON_CYCLE_START - timedelta(minutes=1))
    while True:
        fire = cursor.get_next(datetime)
        if fire.date() != _CRON_CYCLE_START.date():
            break
        times.append(fire.hour * 3600 + fire.minute * 60)
    error = f"Cron schedule fires more frequently than the configured minimum of {minimum_seconds} seconds"
    if any(b - a < minimum_seconds for a, b in zip(times, times[1:])):
        raise ValueError(error)
    if 86400 - times[-1] + times[0] >= minimum_seconds:
        return
    cursor = croniter(f"0 0 {' '.join(fields[2:])}", _CRON_CYCLE_START - timedelta(minutes=1), max_years_between_matches=400)
    first = previous = None
    try:
        while True:
            fire = cursor.get_next(datetime)
            if fire >= _CRON_CYCLE_END:
                break
            if previous is not None and (fire - previous).total_seconds() - times[-1] + times[0] < minimum_seconds:
                raise ValueError(error)
            first = first or fire
            previous = fire
    except CroniterBadDateError:
        # No further matching date exists in the search window. The checks
        # below reject an empty cycle and validate the wraparound gap.
        pass
    if first is None or previous is None:
        raise ValueError("Cron schedule does not produce any run times")
    if (first + timedelta(days=146097) - previous).total_seconds() - times[-1] + times[0] < minimum_seconds:
        raise ValueError(error)


def _cron_field_values(trigger: APSCronTrigger, field_name: str, limit: int) -> list[int]:
    """Return every allowed value for a fixed-size cron field."""
    field = next(field for field in trigger.fields if field.name == field_name)
    values: list[int] = []
    for value in range(limit):
        probe = _CRON_CYCLE_START.replace(**{field_name: value})
        if field.get_next_value(probe) == value:
            values.append(value)
    return values


def _cron_date_trigger(trigger: APSCronTrigger) -> APSCronTrigger:
    """Build a once-per-eligible-day trigger from a full cron trigger."""
    fields = {field.name: str(field) for field in trigger.fields}
    return APSCronTrigger(
        year=fields["year"],
        month=fields["month"],
        day=fields["day"],
        week=fields["week"],
        day_of_week=fields["day_of_week"],
        hour=0,
        minute=0,
        second=0,
        timezone=timezone.utc,
    )


def _validate_cron_frequency(schedule: str, minimum_seconds: int) -> None:
    """Reject a five-field cron expression with any gap below the minimum.

    Cron calendar rules repeat every 400 years. We inspect all times within an
    eligible day, then walk eligible dates over one Gregorian cycle to cover
    gaps across day/month/year boundaries without expanding every individual
    firing.
    """
    trigger = APSCronTrigger.from_crontab(schedule, timezone=timezone.utc)
    hours = _cron_field_values(trigger, "hour", 24)
    minutes = _cron_field_values(trigger, "minute", 60)
    times = sorted(hour * 3600 + minute * 60 for hour in hours for minute in minutes)
    if not times:
        raise ValueError("Cron schedule does not produce any run times")

    for previous, current in zip(times, times[1:], strict=False):
        if current - previous < minimum_seconds:
            raise ValueError(
                f"Cron schedule fires more frequently than the configured minimum "
                f"of {minimum_seconds} seconds"
            )

    # A one-day boundary is already at least the configured minimum, so date
    # restrictions cannot create a shorter gap.
    shortest_possible_cross_day_gap = 86400 - times[-1] + times[0]
    if shortest_possible_cross_day_gap >= minimum_seconds:
        return

    date_trigger = _cron_date_trigger(trigger)
    previous_date = date_trigger.get_next_fire_time(None, _CRON_CYCLE_START)
    if previous_date is None:
        raise ValueError("Cron schedule does not produce any run times")

    while previous_date < _CRON_CYCLE_END:
        current_date = date_trigger.get_next_fire_time(
            previous_date,
            previous_date + timedelta(microseconds=1),
        )
        if current_date is None:
            break
        gap_seconds = (
            (current_date - previous_date).total_seconds() - times[-1] + times[0]
        )
        if gap_seconds < minimum_seconds:
            raise ValueError(
                f"Cron schedule fires more frequently than the configured minimum "
                f"of {minimum_seconds} seconds"
            )
        previous_date = current_date


def validate_trigger_frequency(
    trigger: CronTrigger | IntervalTrigger,
    minimum_seconds: int,
) -> None:
    """Raise ``ValueError`` when a scheduled trigger exceeds the rate limit."""
    if isinstance(trigger, CronTrigger):
        _validate_cron_configuration(trigger.schedule, trigger.semantics, trigger.timezone, minimum_seconds)
        return

    interval_seconds = (
        (trigger.seconds or 0)
        + (trigger.minutes or 0) * 60
        + (trigger.hours or 0) * 3600
    )
    if interval_seconds < minimum_seconds:
        raise ValueError(
            f"Interval must be at least the configured minimum of "
            f"{minimum_seconds} seconds"
        )
