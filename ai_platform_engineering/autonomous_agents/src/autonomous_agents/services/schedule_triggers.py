"""Construct the same trigger for runtime registration and durable admission."""

from datetime import datetime, timezone
from typing import Any

from apscheduler.triggers.base import BaseTrigger
from apscheduler.triggers.cron import CronTrigger as APSCronTrigger
from apscheduler.triggers.interval import IntervalTrigger as APSIntervalTrigger

from autonomous_agents.models import CronTrigger, IntervalTrigger, TaskDefinition
from autonomous_agents.services.unix_cron import UnixCronTrigger


def build_trigger(task: TaskDefinition) -> BaseTrigger | None:
    trigger = task.trigger
    if isinstance(trigger, CronTrigger):
        return (
            UnixCronTrigger(trigger.schedule, trigger.timezone)
            if trigger.semantics == "unix"
            else APSCronTrigger.from_crontab(trigger.schedule, timezone=trigger.timezone)
        )
    if isinstance(trigger, IntervalTrigger):
        return APSIntervalTrigger(seconds=trigger.seconds or 0, minutes=trigger.minutes or 0, hours=trigger.hours or 0)
    return None


def new_cursor(task: TaskDefinition, now: datetime) -> dict[str, Any] | None:
    trigger = build_trigger(task) if task.enabled else None
    if trigger is None:
        return None
    due = trigger.get_next_fire_time(None, now)
    if due is not None:
        # Match BSON date precision before returning or persisting the cursor.
        due = due.astimezone(timezone.utc)
        due = due.replace(microsecond=due.microsecond // 1000 * 1000)
    return {"trigger": task.trigger.model_dump(mode="json"), "due_at": due}
