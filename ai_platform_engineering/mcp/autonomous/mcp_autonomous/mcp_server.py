# Copyright CAIPE Contributors (https://caipe.io)
# SPDX-License-Identifier: Apache-2.0
"""Native task tools routed through the authenticated Autonomous API."""

import functools
from collections.abc import Awaitable, Callable
import logging
import os
from typing import Any, ParamSpec, TypeVar
from urllib.parse import quote

import httpx
from fastmcp import FastMCP
from fastmcp.server.dependencies import get_http_request
from mcp.shared.exceptions import McpError
from mcp.types import INTERNAL_ERROR, INVALID_PARAMS, ErrorData
from pydantic import BaseModel, Field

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
  token = request.headers.get("authorization", "").strip()
  if token.lower().startswith("bearer "):
    token = token[7:].strip()
  if not token:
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


async def _call(method: str, path: str, body: dict[str, Any] | None = None) -> Any:
  base = os.environ.get("AUTONOMOUS_API_URL", "").rstrip("/")
  if not base:
    raise ValueError("AUTONOMOUS_API_URL must point to the authenticated Autonomous API")
  headers = {"Authorization": f"Bearer {_caller_token()}"}
  async with httpx.AsyncClient(timeout=float(os.environ.get("HTTP_TIMEOUT", "30"))) as client:
    response = await client.request(method, f"{base}/{path}", headers=headers, json=body)
    response.raise_for_status()
    return response.json() if response.content else {"deleted": True}


def _task_path(task_id: str) -> str:
  return f"tasks/{quote(task_id, safe='')}"


def _with_chat_url(task: dict[str, Any]) -> dict[str, Any]:
  chat_id = task.get("chat_conversation_id")
  if not chat_id:
    return task
  return {**task, "chat_url": f"/chat/{quote(str(chat_id), safe='')}"}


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
