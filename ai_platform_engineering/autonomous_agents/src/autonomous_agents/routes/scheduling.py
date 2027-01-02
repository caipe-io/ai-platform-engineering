"""Additional scheduling operations shared by the UI and MCP clients."""

from fastapi import APIRouter, HTTPException, Query, Request

from autonomous_agents.models import TaskDefinition
from autonomous_agents.routes.tasks import _assert_task_access, _get_caller, update_task
from autonomous_agents.services.delayed_runs import (
    DelayedRunConflictError,
    DelayedRunCreate,
    create_delayed_run,
    list_delayed_runs,
)
from autonomous_agents.services.dynamic_agents_client import DynamicAgentsClientError, validate_restore_target
from autonomous_agents.services.task_lifecycle import get_task_store

router = APIRouter(tags=["tasks"])


async def owned_task(task_id: str, request: Request) -> TaskDefinition:
    """Resolve a task and enforce the existing owner/admin access policy.

    Args:
        task_id: Task identifier.
        request: Authenticated caller request.

    Returns:
        The accessible task.

    Raises:
        HTTPException: The task is missing or the caller cannot access it.
    """
    task = await get_task_store().get(task_id)
    if task is None:
        raise HTTPException(status_code=404, detail="Task not found")
    email, is_admin, _ = _get_caller(request)
    _assert_task_access(task, email, is_admin)
    return task


@router.post("/tasks/{task_id}/one-off-runs", status_code=201)
async def schedule_one_off(task_id: str, payload: DelayedRunCreate, request: Request) -> dict:
    """Queue one run, including on a paused task, without editing its trigger.

    Args:
        task_id: Accessible task identifier.
        payload: Exactly one timezone-aware run_at or delay_minutes, with an
            optional prompt override.
        request: Authenticated caller request.

    Returns:
        The persisted request.
    """
    task = await owned_task(task_id, request)
    try:
        return await create_delayed_run(task, payload)
    except DelayedRunConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.get("/tasks/{task_id}/one-off-runs")
async def get_one_off_runs(task_id: str, request: Request, status: list[str] | None = Query(default=None)) -> dict:
    """Read one-off requests for an accessible task.

    Args:
        task_id: Task identifier.
        request: Authenticated caller request.
        status: Optional request status filter.

    Returns:
        Matching requests in descending run-time order.
    """
    await owned_task(task_id, request)
    return {"items": await list_delayed_runs(task_id, status)}


@router.post("/tasks/{task_id}/restore/{version}")
async def restore_version(task_id: str, version: int, request: Request) -> dict:
    """Restore saved settings as a new task version using ordinary edit checks.

    Args:
        task_id: Accessible task identifier.
        version: Saved version to restore.
        request: Authenticated caller request.

    Returns:
        The revised task after runtime schedule synchronization.
    """
    task = await owned_task(task_id, request)
    snapshot = next((item for item in task.versions if item["version"] == version), None)
    if snapshot is None:
        raise HTTPException(status_code=404, detail="Version not found")
    # Revalidate stored definitions and reuse the ordinary authorization,
    # secret preservation, revision and runtime synchronization path.
    restored = TaskDefinition.model_validate(
        {
            **task.model_dump(),
            **snapshot["definition"],
            "id": task.id,
            "version": task.version,
            "next_run_at": None,
        }
    )
    # Restore requests carry only a version. Validate the resolved target with
    # the persisted owner, never an identity from the snapshot or request body.
    try:
        valid = (
            task.owner_id and task.owner_sub and restored.dynamic_agent_id
            and await validate_restore_target(restored.dynamic_agent_id, task.owner_id, task.owner_sub)
        )
    except DynamicAgentsClientError as exc:
        raise HTTPException(status_code=503, detail="Target validation unavailable.") from exc
    if not valid:
        raise HTTPException(status_code=422, detail="Choose a compatible agent before restoring this task.")
    return await update_task(task_id, restored, request)
