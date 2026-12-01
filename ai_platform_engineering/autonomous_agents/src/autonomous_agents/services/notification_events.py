"""Publish terminal outcomes of owned autonomous runs to the CAIPE inbox."""

import logging
import os

import httpx

from autonomous_agents.models import TaskDefinition, TaskRun, TaskStatus

logger = logging.getLogger(__name__)


async def notify_autonomous_run(task: TaskDefinition, run: TaskRun) -> None:
    base_url = os.getenv("NOTIFICATIONS_INTERNAL_URL", "").strip()
    token = os.getenv("NOTIFICATIONS_INTERNAL_TOKEN", "").strip()
    if not (
        base_url
        and token
        and (task.owner_sub or task.owner_id)
        and task.dynamic_agent_id
        and run.finished_at
        and run.status in (TaskStatus.SUCCESS, TaskStatus.FAILED)
    ):
        return

    succeeded = run.status == TaskStatus.SUCCESS
    payload = {
        "id": run.run_id,
        "version": 1,
        "type": "agent.completed" if succeeded else "agent.failed",
        "occurred_at": run.finished_at.isoformat(),
        "resource": {"type": "autonomous_agent", "id": task.dynamic_agent_id},
        "attempt_id": run.run_id,
        "recipients": [{"subject": task.owner_sub} if task.owner_sub else {"email": task.owner_id}],
        "data": {
            "status": run.status.value,
            "title": "Autonomous task completed" if succeeded else "Autonomous task failed",
            "summary": f"{task.name[:420]} {'completed' if succeeded else 'failed'}.",
            "href": "/autonomous",
        },
    }
    try:
        async with httpx.AsyncClient(timeout=2.0, follow_redirects=False) as client:
            response = await client.post(
                f"{base_url.rstrip('/')}/api/internal/notifications/events",
                json=payload,
                headers={"Authorization": f"Bearer {token}"},
            )
            if response.status_code != 202:
                logger.warning("Autonomous notification for run %s was rejected (HTTP %s)", run.run_id, response.status_code)
    except (httpx.HTTPError, ValueError):
        logger.warning("Could not publish autonomous notification for run %s", run.run_id)
