# Copyright CAIPE Contributors (https://caipe.io)
# SPDX-License-Identifier: Apache-2.0
"""Native task tools routed through the authenticated Autonomous API."""

import functools
from collections.abc import Awaitable, Callable
from datetime import datetime
import logging
import os
from typing import Any, ParamSpec, TypeVar
from urllib.parse import quote

import httpx
from fastmcp import FastMCP
from fastmcp.server.dependencies import get_http_request
from mcp.shared.exceptions import McpError
from mcp.types import INTERNAL_ERROR, INVALID_PARAMS, ErrorData
from pydantic import BaseModel, Field, model_validator

logger = logging.getLogger(__name__)
P = ParamSpec("P")
T = TypeVar("T")

_CRON_HELP = (
  "Cron uses Autonomous/APScheduler syntax: weekday 0 is Monday and 6 is Sunday. "
  "Use named weekdays such as MON-FRI or FRI to avoid Unix cron numbering. "
  "Day-of-month and weekday restrictions both apply."
)


class CreateTaskArgs(BaseModel):
  task: dict[str, Any] = Field(
    description=(
      "Task definition: name, dynamic_agent_id, prompt, trigger and enabled. "
      "The prompt is the work to perform immediately at each scheduled run, "
      "not a request to create another schedule. Make it self-contained so the target agent "
      "can act without the setup conversation or asking when to run. "
      "A cron trigger has type=cron, schedule (five fields) and timezone (IANA name). "
      + _CRON_HELP
      + " An interval trigger has type=interval and seconds. Use list_agents for target IDs. "
      "The server assigns the task ID and owner."
    )
  )


class TaskIdArgs(BaseModel):
  task_id: str = Field(description="Existing task ID returned by create_task or list_tasks. If the user refers to a task by name, call list_tasks to resolve its ID before changing it.")


class UpdateTaskArgs(TaskIdArgs):
  changes: dict[str, Any] = Field(description=(
    "Fields to replace, such as name, prompt, trigger or enabled. Unspecified fields are preserved. "
    "Set enabled=false to pause or true to resume. To change a trigger, supply its complete configuration. "
    + _CRON_HELP
  ))


def _caller_token() -> str:
  try:
    request = get_http_request()
  except RuntimeError as exc:
    raise ValueError("Autonomous tools require an authenticated caller token") from exc
  # Installed Scheduler clients carry the user's JWT on this dedicated header;
  # Authorization can instead identify the gateway. Keep that identity contract
  # when those clients use the compatibility tools on this server.
  token = (request.headers.get("x-caipe-caller-token") or request.headers.get("authorization", "")).strip()
  if token.lower().startswith("bearer "):
    token = token[7:].strip()
  if not token or token.lower() == "bearer":
    raise ValueError("Autonomous tools require an authenticated caller token")
  return token


def _handle_errors(func: Callable[P, Awaitable[T]]) -> Callable[P, Awaitable[T]]:
  @functools.wraps(func)
  async def wrapper(*args: P.args, **kwargs: P.kwargs) -> T:
    try:
      return await func(*args, **kwargs)
    except McpError:
      raise
    except ValueError as exc:
      raise McpError(ErrorData(code=INVALID_PARAMS, message=str(exc))) from exc
    except httpx.HTTPStatusError as exc:
      raise McpError(
        ErrorData(
          code=INTERNAL_ERROR,
          message=f"Autonomous API returned HTTP {exc.response.status_code}: {exc.response.text[:300]}",
        )
      ) from exc
    except httpx.RequestError as exc:
      logger.warning("Autonomous API request failed: %s", type(exc).__name__)
      raise McpError(ErrorData(code=INTERNAL_ERROR, message="Autonomous API is unavailable")) from exc

  return wrapper


async def _call(method: str, path: str, body: dict[str, Any] | None = None, *, params: Any = None) -> Any:
  base = os.environ.get("AUTONOMOUS_API_URL", "").rstrip("/")
  if not base:
    raise ValueError("AUTONOMOUS_API_URL must point to the authenticated Autonomous API")
  headers = {"Authorization": f"Bearer {_caller_token()}"}
  async with httpx.AsyncClient(timeout=float(os.environ.get("HTTP_TIMEOUT", "30"))) as client:
    response = await client.request(method, f"{base}/{path}", headers=headers, json=body, params=params)
    response.raise_for_status()
    return response.json() if response.content else {"deleted": True}


def _task_path(task_id: str) -> str:
  return f"tasks/{quote(task_id, safe='')}"


def _with_chat_url(task: dict[str, Any]) -> dict[str, Any]:
  chat_id = task.get("chat_conversation_id")
  if not chat_id:
    return task
  return {**task, "chat_url": f"/chat/{quote(str(chat_id), safe='')}"}


class ScheduleIdArgs(BaseModel):
  schedule_id: str = Field(description="Existing schedule ID returned by list_schedules.")


class CreateScheduleArgs(BaseModel):
  agent_id: str
  title: str
  message_template: str
  cron: str = Field(description="Five-field Unix cron. Prefer named weekdays such as MON-FRI.")
  tz: str
  attributes: dict[str, Any] = Field(default_factory=dict)
  edit_agent_id: str | None = None


class PatchScheduleArgs(ScheduleIdArgs):
  agent_id: str | None = None
  title: str | None = None
  message_template: str | None = None
  cron: str | None = None
  tz: str | None = None
  enabled: bool | None = None
  attributes: dict[str, Any] | None = None
  edit_agent_id: str | None = None


class ListSchedulesArgs(BaseModel):
  agent_id: str | None = None


class ScheduleOneOffArgs(ScheduleIdArgs):
  run_at: datetime | None = None
  delay_minutes: int | None = Field(default=None, ge=0)
  message_template: str | None = None
  reason: str | None = None
  metadata: dict[str, Any] = Field(default_factory=dict)
  retry_num: int | None = Field(default=None, ge=0)
  retry_limit: int | None = Field(default=None, ge=0)

  @model_validator(mode="after")
  def validate_time(self) -> "ScheduleOneOffArgs":
    if (self.run_at is None) == (self.delay_minutes is None):
      raise ValueError("Pass exactly one of run_at or delay_minutes")
    return self


class ListOneOffRunsArgs(ScheduleIdArgs):
  status: list[str] | None = None


class RestoreVersionArgs(TaskIdArgs):
  version: int = Field(ge=1)


def _schedule_path(schedule_id: str) -> str:
  return f"schedules/{quote(schedule_id, safe='')}"


def register_tools(server: FastMCP) -> None:
  @server.tool(description=(
    "Create a new Autonomous task for the authenticated user. "
    "Check list_tasks for an existing match first; requests to change an existing task use update_task, not create_task. "
    "Supports cron, interval and signed webhook triggers. "
    "If chat-history publication is enabled, results appear in a separate task chat; otherwise use list_task_runs. "
    "use the returned chat_url exactly as provided rather than inventing a hostname. "
    "Webhook signing credentials are returned once for sender setup."
  ))
  @_handle_errors
  async def create_task(args: CreateTaskArgs) -> dict[str, Any]:
    return _with_chat_url(await _call("POST", "tasks", args.task))

  @server.tool(description="List the authenticated user's Autonomous tasks and schedules. Use this to resolve task names to IDs before edits, pause/resume, or status requests; do not create a replacement task.")
  @_handle_errors
  async def list_tasks() -> list[dict[str, Any]]:
    return [_with_chat_url(task) for task in await _call("GET", "tasks")]

  @server.tool(description="Discover agents the authenticated user can automate, with their IDs and names.")
  @_handle_errors
  async def list_agents() -> dict[str, Any]:
    return await _call("GET", "agents")

  @server.tool(description="Read an Autonomous task's current configuration before editing it.")
  @_handle_errors
  async def get_task(args: TaskIdArgs) -> dict[str, Any]:
    return _with_chat_url(await _call("GET", _task_path(args.task_id)))

  @server.tool(description="Edit an Autonomous task's name, prompt or schedule, or pause/resume it with enabled. Preserves unspecified fields and immutable ownership.")
  @_handle_errors
  async def update_task(args: UpdateTaskArgs) -> dict[str, Any]:
    path = _task_path(args.task_id)
    for attempt in range(3):
      current = await _call("GET", path)
      payload = {**current, **args.changes, "id": args.task_id, "revision": current["revision"]}
      try:
        return _with_chat_url(await _call("PUT", path, payload))
      except httpx.HTTPStatusError as exc:
        if exc.response.status_code != 409 or attempt == 2:
          raise
    raise RuntimeError("Task update retry limit exhausted")

  @server.tool(description="Delete an Autonomous task owned by the authenticated user.")
  @_handle_errors
  async def delete_task(args: TaskIdArgs) -> dict[str, Any]:
    return await _call("DELETE", _task_path(args.task_id))

  @server.tool(description="Run an Autonomous task once now without changing its schedule or enabled state. A paused recurring schedule stays paused.")
  @_handle_errors
  async def run_task(args: TaskIdArgs) -> dict[str, Any]:
    return await _call("POST", f"{_task_path(args.task_id)}/run")

  @server.tool(description="Read an Autonomous task's execution results and errors.")
  @_handle_errors
  async def list_task_runs(args: TaskIdArgs) -> list[dict[str, Any]]:
    return await _call("GET", f"{_task_path(args.task_id)}/runs")

  @server.tool(description="Restore saved task settings as a new version, preserving current ownership and signing credentials.")
  @_handle_errors
  async def restore_task_version(args: RestoreVersionArgs) -> dict[str, Any]:
    return await _call("POST", f"{_task_path(args.task_id)}/restore/{args.version}")

  # Installed agent allowlists retain these tool names. Each adapter reaches
  # the same authenticated Autonomous lifecycle and never a second executor.
  @server.tool(description="Create a recurring Autonomous job using the installed scheduling tool contract.")
  @_handle_errors
  async def create_schedule(args: CreateScheduleArgs) -> dict[str, Any]:
    return await _call("POST", "schedules", args.model_dump(exclude_none=True))

  @server.tool(description="List the authenticated user's recurring Autonomous schedules.")
  @_handle_errors
  async def list_schedules(args: ListSchedulesArgs) -> dict[str, Any]:
    return await _call("GET", "schedules", params=args.model_dump(exclude_none=True))

  @server.tool(description="Read a recurring Autonomous schedule by its existing schedule ID.")
  @_handle_errors
  async def get_schedule(args: ScheduleIdArgs) -> dict[str, Any]:
    return await _call("GET", _schedule_path(args.schedule_id))

  @server.tool(description="Change only the supplied fields of an existing recurring Autonomous schedule.")
  @_handle_errors
  async def update_schedule(args: PatchScheduleArgs) -> dict[str, Any]:
    return await _call("PATCH", _schedule_path(args.schedule_id), args.model_dump(exclude_unset=True, exclude={"schedule_id"}))

  @server.tool(description="Pause future scheduled runs without deleting the task or interrupting an active run.")
  @_handle_errors
  async def pause_schedule(args: ScheduleIdArgs) -> dict[str, Any]:
    return await _call("PATCH", _schedule_path(args.schedule_id), {"enabled": False})

  @server.tool(description="Resume future scheduled runs without creating an immediate run.")
  @_handle_errors
  async def resume_schedule(args: ScheduleIdArgs) -> dict[str, Any]:
    return await _call("PATCH", _schedule_path(args.schedule_id), {"enabled": True})

  @server.tool(description="Resume future scheduled runs. Equivalent to resume_schedule.")
  @_handle_errors
  async def restart_schedule(args: ScheduleIdArgs) -> dict[str, Any]:
    return await _call("PATCH", _schedule_path(args.schedule_id), {"enabled": True})

  @server.tool(description="Schedule one run of an existing task at run_at or after delay_minutes. It runs even if the recurring schedule is paused.")
  @_handle_errors
  async def schedule_one_off(args: ScheduleOneOffArgs) -> dict[str, Any]:
    return await _call("POST", f"{_schedule_path(args.schedule_id)}/one-off-runs", args.model_dump(mode="json", exclude_none=True, exclude={"schedule_id"}))

  @server.tool(description="List delayed one-off requests and their outcomes for a recurring task.")
  @_handle_errors
  async def list_one_off_runs(args: ListOneOffRunsArgs) -> dict[str, Any]:
    return await _call("GET", f"{_schedule_path(args.schedule_id)}/one-off-runs", params=[("status", status) for status in args.status or []])

  @server.tool(description="Delete an existing recurring Autonomous task and cancel its pending one-off requests.")
  @_handle_errors
  async def delete_schedule(args: ScheduleIdArgs) -> dict[str, Any]:
    return await _call("DELETE", _schedule_path(args.schedule_id))
