"""Compatibility contract for installed scheduler MCP tools.

These endpoints operate exclusively on Autonomous tasks. No legacy scheduler,
Kubernetes API, shared scheduler token, or second execution engine is involved.
"""

import json
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from autonomous_agents.models import CronTrigger, TaskCreate, TaskDefinition
from autonomous_agents.routes import tasks
from autonomous_agents.routes.scheduling import get_one_off_runs, owned_task, schedule_one_off
from autonomous_agents.services.delayed_runs import DelayedRunCreate

router = APIRouter(tags=["scheduler-compatibility"])


class ScheduleCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    agent_id: str
    title: str = Field(min_length=1, max_length=200)
    message_template: str
    cron: str
    tz: str
    attributes: dict[str, Any] = Field(default_factory=dict)
    edit_agent_id: str | None = None


class SchedulePatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    agent_id: str | None = None
    title: str | None = Field(default=None, min_length=1, max_length=200)
    message_template: str | None = None
    cron: str | None = None
    tz: str | None = None
    enabled: bool | None = None
    attributes: dict[str, Any] | None = None
    edit_agent_id: str | None = None


def schedule_payload(task: dict) -> dict:
    return {
        **task,
        "schedule_id": task["id"],
        "title": task["name"],
        "agent_id": task["dynamic_agent_id"],
        "message_template": task["prompt"],
        "cron": task["trigger"].get("schedule"),
        "tz": task["trigger"].get("timezone", "UTC"),
        "owner_user_id": task["owner_id"],
    }


@router.get("/schedules")
async def list_schedules(request: Request, agent_id: str | None = None) -> dict:
    """List caller-owned cron tasks, optionally filtered by execution agent.

    Args:
        request: Authenticated caller request.
        agent_id: Optional execution agent filter.

    Returns:
        Scheduler-compatible task records.
    """
    caller_email, _, _ = tasks._get_caller(request)
    return {
        "items": [
            schedule_payload(task)
            for task in await tasks.list_tasks(request)
            if task["trigger"]["type"] == "cron"
            and (not agent_id or task["dynamic_agent_id"] == agent_id)
            and (caller_email is None or task["owner_id"] == caller_email)
        ]
    }


@router.post("/schedules", status_code=201)
async def create_schedule(payload: ScheduleCreate, request: Request) -> dict:
    """Create an owned Autonomous task using Unix cron semantics.

    Args:
        payload: Schedule definition; weekday zero means Sunday.
        request: Authenticated caller request.

    Returns:
        The persisted task through the compatibility contract.
    """
    try:
        task = TaskCreate(
            name=payload.title,
            dynamic_agent_id=payload.agent_id,
            prompt=payload.message_template,
            trigger=CronTrigger(schedule=payload.cron, timezone=payload.tz, semantics="unix"),
            attributes=payload.attributes,
            edit_agent_id=payload.edit_agent_id,
        )
    except ValidationError as exc:
        raise HTTPException(status_code=422, detail=json.loads(exc.json(include_url=False))) from exc
    return schedule_payload(await tasks.create_task(task, request))


@router.get("/schedules/{task_id}")
async def get_schedule(task_id: str, request: Request) -> dict:
    """Read an owned schedule through the compatibility contract.

    Args:
        task_id: Task identifier.
        request: Authenticated owner request.

    Returns:
        The requested task.
    """
    await _owned_schedule(task_id, request)
    return schedule_payload(await tasks.get_task(task_id, request))


@router.patch("/schedules/{task_id}")
async def patch_schedule(task_id: str, payload: SchedulePatch, request: Request) -> dict:
    """Update an owned task and synchronize its recurring schedule.

    Args:
        task_id: Task identifier.
        payload: Changed fields. Explicit cron expressions use Unix semantics;
            timezone-only edits preserve the existing dialect.
        request: Authenticated owner request.

    Returns:
        The revised task, with prior settings retained in version history.
    """
    task = await _owned_schedule(task_id, request)
    fields = payload.model_dump(exclude_unset=True)
    replacements = {"agent_id": "dynamic_agent_id", "title": "name", "message_template": "prompt"}
    updated = task.model_dump()
    for key, value in fields.items():
        if key not in {"cron", "tz"}:
            updated[replacements.get(key, key)] = value
    if "cron" in fields or "tz" in fields:
        updated["trigger"] = {
            "type": "cron",
            "semantics": "unix" if "cron" in fields else getattr(task.trigger, "semantics", "unix"),
            "schedule": fields.get("cron", getattr(task.trigger, "schedule", "")),
            "timezone": fields.get("tz", getattr(task.trigger, "timezone", "UTC")),
        }
    try:
        definition = TaskDefinition.model_validate(updated)
    except ValidationError as exc:
        raise HTTPException(status_code=422, detail=json.loads(exc.json(include_url=False))) from exc
    return schedule_payload(await tasks.update_task(task_id, definition, request))


@router.delete("/schedules/{task_id}")
async def delete_schedule(task_id: str, request: Request) -> dict:
    """Delete an owned task and cancel pending requests.

    Args:
        task_id: Task identifier.
        request: Authenticated owner request.

    Returns:
        The deleted task identifier.
    """
    await _owned_schedule(task_id, request)
    await tasks.delete_task(task_id, request)
    return {"deleted": task_id}


async def _owned_schedule(task_id: str, request: Request) -> TaskDefinition:
    task = await owned_task(task_id, request)
    email, _, _ = tasks._get_caller(request)
    tasks._assert_task_access(task, email, False)
    return task


@router.post("/schedules/{task_id}/one-off-runs", status_code=201)
async def create_schedule_one_off(task_id: str, payload: DelayedRunCreate, request: Request) -> dict:
    """Queue one run of an owned task without changing its recurring trigger.

    Args:
        task_id: Task identifier.
        payload: Exactly one timezone-aware run_at or delay_minutes, with an
            optional prompt override.
        request: Authenticated owner request.

    Returns:
        The persisted one-off request.
    """
    await _owned_schedule(task_id, request)
    return await schedule_one_off(task_id, payload, request)


@router.get("/schedules/{task_id}/one-off-runs")
async def list_schedule_one_offs(
    task_id: str, request: Request, status: list[str] | None = Query(default=None)
) -> dict:
    """List an owned task's one-off requests without changing them.

    Args:
        task_id: Task identifier.
        request: Authenticated owner request.
        status: Optional request status filter.

    Returns:
        Matching requests in descending run-time order.
    """
    await _owned_schedule(task_id, request)
    return await get_one_off_runs(task_id, request, status)
