"""Autonomous task tools using the authenticated CAIPE BFF boundary."""

import os
from typing import Any
from urllib.parse import quote

import httpx
from pydantic import BaseModel, Field

from .mcp_server import _handle_errors, _headers


class CreateTaskArgs(BaseModel):
    task: dict[str, Any] = Field(description="Task definition: name, dynamic_agent_id, prompt, trigger (cron, interval or webhook), enabled, optional attributes and edit_agent_id. For standard cron set trigger.semantics=unix. Owner and ID are assigned by the server.")


class TaskIdArgs(BaseModel):
    task_id: str


class UpdateTaskArgs(TaskIdArgs):
    changes: dict[str, Any] = Field(description="Task fields to change. Unspecified fields are preserved.")


class RestoreTaskArgs(TaskIdArgs):
    version: int = Field(ge=1)


def register_autonomous_tools(server: Any) -> None:
    async def call(method: str, path: str, body: dict | None = None) -> Any:
        base = os.environ["AUTONOMOUS_API_URL"].rstrip("/")
        async with httpx.AsyncClient(timeout=float(os.environ.get("HTTP_TIMEOUT", "30"))) as client:
            response = await client.request(method, f"{base}/{path}", headers=_headers(), json=body)
            response.raise_for_status()
            return response.json() if response.content else {"deleted": True}

    def path(task_id: str) -> str:
        return f"tasks/{quote(task_id, safe='')}"

    @server.tool(name="create_task", description="Create an autonomous task for the authenticated user. Supports cron, interval and signed webhooks. Use list_agents to discover usable target IDs. Webhook signing credentials are returned once for sender setup.")
    @_handle_errors
    async def create_task(args: CreateTaskArgs) -> dict:
        return await call("POST", "tasks", args.task)

    @server.tool(name="list_tasks", description="List autonomous tasks and their schedules, attributes, last runs and version history.")
    @_handle_errors
    async def list_tasks() -> list:
        return await call("GET", "tasks")

    @server.tool(name="list_agents", description="List the agents the authenticated user can automate, with their IDs and names.")
    @_handle_errors
    async def list_agents() -> dict:
        return await call("GET", "agents")

    @server.tool(name="get_task", description="Fetch a task before editing it, including its current version.")
    @_handle_errors
    async def get_task(args: TaskIdArgs) -> dict:
        return await call("GET", path(args.task_id))

    @server.tool(name="update_task", description="Change an autonomous task. Set enabled=false to pause or enabled=true to resume. Preserves unspecified fields and records a restorable version.")
    @_handle_errors
    async def update_task(args: UpdateTaskArgs) -> dict:
        current = await call("GET", path(args.task_id))
        return await call("PUT", path(args.task_id), {**current, **args.changes, "id": args.task_id, "version": current["version"]})

    @server.tool(name="delete_task", description="Delete an autonomous task and cancel its pending one-off requests.")
    @_handle_errors
    async def delete_task(args: TaskIdArgs) -> dict:
        return await call("DELETE", path(args.task_id))

    @server.tool(name="run_task", description="Run an enabled autonomous task now. For a delayed run use schedule_one_off with the task ID as schedule_id.")
    @_handle_errors
    async def run_task(args: TaskIdArgs) -> dict:
        return await call("POST", f"{path(args.task_id)}/run")

    @server.tool(name="list_task_runs", description="Read execution results and errors for an autonomous task.")
    @_handle_errors
    async def list_task_runs(args: TaskIdArgs) -> list:
        return await call("GET", f"{path(args.task_id)}/runs")

    @server.tool(name="restore_task_version", description="Restore a saved task version as a new version, retaining owner and current signing credentials.")
    @_handle_errors
    async def restore_task_version(args: RestoreTaskArgs) -> dict:
        return await call("POST", f"{path(args.task_id)}/restore/{args.version}")
