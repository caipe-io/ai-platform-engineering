"""Unix cron semantics alongside the existing APScheduler dialect.

APScheduler numbers Monday as zero and intersects day fields. Unix cron
numbers Sunday as zero and unions restricted day-of-month/day-of-week fields.
Keep the dialect explicit so existing Autonomous tasks retain their semantics.
"""

from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from apscheduler.triggers.base import BaseTrigger
from croniter import croniter


class UnixCronTrigger(BaseTrigger):
    def __init__(self, schedule: str, timezone: str = "UTC") -> None:
        if len(schedule.split()) != 5 or not croniter.is_valid(schedule):
            raise ValueError("Expected a valid five-field cron expression")
        self.schedule = schedule
        self.timezone = ZoneInfo(timezone)

    def get_next_fire_time(self, previous_fire_time: datetime | None, now: datetime) -> datetime | None:
        base = previous_fire_time or now - timedelta(microseconds=1)
        return croniter(self.schedule, base.astimezone(self.timezone)).get_next(datetime)

    def __str__(self) -> str:
        return f"cron[{self.schedule}, {self.timezone}]"
