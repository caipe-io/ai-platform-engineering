"""Unix cron semantics alongside the existing APScheduler dialect.

APScheduler numbers Monday as zero and intersects day fields. Unix cron
numbers Sunday as zero and unions restricted day-of-month/day-of-week fields.
Keep the dialect explicit so existing Autonomous tasks retain their semantics.
"""

import re
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from apscheduler.triggers.base import BaseTrigger
from croniter import croniter


def validate_unix_cron_expression(schedule: str) -> None:
    if re.search(r"(?<![A-Z])R(?![A-Z])", schedule.upper()):
        raise ValueError("Random cron fields are not supported")
    if len(schedule.split()) != 5 or not croniter.is_valid(schedule):
        raise ValueError("Expected a valid five-field cron expression")


class UnixCronTrigger(BaseTrigger):
    def __init__(self, schedule: str, timezone: str = "UTC") -> None:
        validate_unix_cron_expression(schedule)
        self.schedule = schedule
        self.timezone = ZoneInfo(timezone)

    def get_next_fire_time(self, previous_fire_time: datetime | None, now: datetime) -> datetime | None:
        base = previous_fire_time or now.astimezone(timezone.utc) - timedelta(microseconds=1)
        # Iterate wall-clock slots, skipping nonexistent local times. Aware
        # croniter iteration can synthesize extra fires across a DST jump.
        local_base = base.astimezone(self.timezone).replace(tzinfo=None)
        cursor = croniter(self.schedule, local_base)
        while True:
            local = cursor.get_next(datetime)
            if local.year > base.year + 400:
                raise ValueError("Cron schedule does not produce a valid local run time")
            candidate = local.replace(tzinfo=self.timezone, fold=0)
            utc = candidate.astimezone(timezone.utc)
            if utc > base.astimezone(timezone.utc) and utc.astimezone(self.timezone).replace(tzinfo=None) == local:
                return candidate

    def __str__(self) -> str:
        return f"cron[{self.schedule}, {self.timezone}]"
