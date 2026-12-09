"""Task definition lifecycle: store singleton, runtime sync, preflight.

This module owns the "what happens when a task definition is created /
updated / deleted" orchestration that used to live mixed into
``routes/tasks.py``. The split mirrors PR1's
``scheduler.py`` -> ``services/task_runner.py`` extraction:

* ``routes/tasks.py`` keeps the FastAPI handlers + wire-shape rendering
  (``_serialize_task`` / ``_serialize_trigger``).
* ``services/task_lifecycle.py`` (this module) owns the
  :class:`~autonomous_agents.services.mongo.TaskStore` singleton, the
  scheduler / webhook-runtime hot-reload coordinators, the
  pre-flight orchestration (spec #099 FR-001..005), and the
  best-effort chat-publish wrappers (FR-007).
* ``services/task_runner.py`` (PR1) owns the per-run execution
  pipeline -- a distinct lifecycle stage.

The contract between this module and the routes module is the public
``get_task_store`` / ``set_task_store`` accessors plus the public
lifecycle helpers imported by the route handlers.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timezone

from autonomous_agents.config import get_settings
from autonomous_agents.models import (
    Acknowledgement,
    CronTrigger,
    IntervalTrigger,
    TaskDefinition,
    WebhookTrigger,
)
from autonomous_agents.services.dynamic_agents_client import preflight_dynamic_agent
from autonomous_agents.services.mongo import (
    TaskConflictError,
    TaskNotFoundError,
    TaskStore,
)
from autonomous_agents.services.schedule_triggers import build_trigger, new_cursor
from autonomous_agents.services.schedule_validation import validate_trigger_frequency
from autonomous_agents.services.scheduler import (
    register_scheduler_task,
    unregister_scheduler_task,
)
from autonomous_agents.services.task_runner import get_chat_history_publisher
from autonomous_agents.services.webhook_runtime import (
    register_webhook_task,
    unregister_webhook_task,
)

logger = logging.getLogger("autonomous_agents")


# Module-level TaskStore singleton. Injected by the FastAPI lifespan
# in ``main.py`` once the MongoDB connection is established. Tests that
# exercise the routes without running the lifespan MUST inject a tiny
# in-file fake via :func:`set_task_store` before calling handlers --
# we refuse to silently lazy-build a fallback so production
# mis-configuration (MongoDB required) cannot hide behind a noop.
_task_store: TaskStore | None = None


def get_task_store() -> TaskStore:
    """Return the active :class:`TaskStore`.

    Raises :class:`RuntimeError` if no store has been injected yet.
    The lifespan hook in ``main.py`` always runs first in production;
    tests must call :func:`set_task_store` explicitly.
    """
    if _task_store is None:
        raise RuntimeError(
            "TaskStore not initialized -- call set_task_store(...) "
            "(the FastAPI lifespan does this automatically after "
            "connecting to MongoDB)"
        )
    return _task_store


def set_task_store(store: TaskStore) -> None:
    """Inject the active :class:`TaskStore` -- called from the FastAPI lifespan."""
    global _task_store
    _task_store = store


async def sync_task_to_runtime(task: TaskDefinition) -> None:
    """Reflect a stored task into the live scheduler + webhook runtime.

    The CRUD handlers are the only place that should be calling the
    hot-reload helpers, so centralising the dispatch here makes it
    impossible for a future endpoint to update one and forget the
    other. Both helpers are idempotent and skip non-matching trigger
    types, so calling them unconditionally is safe and keeps
    enable/disable toggles from leaving stale entries behind.
    """
    register_scheduler_task(task)
    register_webhook_task(task)


def validate_task_for_runtime(task: TaskDefinition) -> None:
    """Validate trigger fields that runtime registration would reject.

    This is intentionally side-effect free so update routes can reject malformed
    trigger edits before replacing the stored task definition.
    """
    # Paused tasks still need a valid cron expression so one-off execution and
    # later activation do not leave an invalid saved recurring definition.
    if isinstance(task.trigger, CronTrigger):
        build_trigger(task)
    if not task.enabled:
        return
    if isinstance(task.trigger, (CronTrigger, IntervalTrigger)):
        validate_trigger_frequency(
            task.trigger,
            get_settings().minimum_schedule_interval_seconds,
        )
        cursor = new_cursor(task, datetime.now(timezone.utc))
        if cursor is None or cursor["due_at"] is None:
            raise ValueError("Schedule does not produce any run times")


def detach_task_from_runtime(task_id: str) -> None:
    """Drop a task from both the scheduler and webhook runtime.

    Mirrors :func:`sync_task_to_runtime` for the delete path. Both
    underlying helpers return a bool rather than raising on
    ``not found``, so this is safe to call for a webhook-only or
    disabled task whose id was never registered with one or the
    other side.
    """
    unregister_scheduler_task(task_id)
    unregister_webhook_task(task_id)


# ---------------------------------------------------------------------------
# Pre-flight orchestration (spec #099, FR-001..005)
# ---------------------------------------------------------------------------

def ack_relevant_changed(old: TaskDefinition | None, new: TaskDefinition) -> bool:
    """Return True if a re-ack is warranted for a task update.

    Re-ack on prompt or dynamic_agent_id changes -- those change what the
    dynamic-agents runtime would do at run time, including the routing
    target itself. Trigger / enabled / metadata changes don't affect
    routing so we keep the existing ack to avoid an unnecessary backend
    round-trip on every enable/disable toggle.
    """
    if old is None:
        return True
    return (
        old.prompt != new.prompt
        or old.dynamic_agent_id != new.dynamic_agent_id
    )


async def _run_preflight_and_persist(task_id: str) -> None:
    """Background coroutine: call preflight and persist the result on the task.

    Runs after CREATE / qualifying UPDATE so the user gets a fast 2xx
    response and the badge updates async (~ tens of ms locally,
    seconds against a slow supervisor). Failures NEVER raise out of
    this coroutine — preflight() returns an ``Acknowledgement`` even
    for transport errors and we persist whatever we got.
    """
    store = get_task_store()
    task = await store.get(task_id)
    if task is None:
        # User deleted the task between CREATE and the background tick.
        # Nothing to persist; nothing to log loudly.
        return
    try:
        if not task.dynamic_agent_id:
            # Every task must target a dynamic agent. Surface an actionable
            # ack rather than dispatching a task that has no execution
            # backend (the run would fail at fire time otherwise).
            ack = Acknowledgement.application_failure(
                "Task has no dynamic_agent_id; edit the task and select a "
                "custom agent so the autonomous service can dispatch it to "
                "the dynamic-agents runtime."
            )
        else:
            ack = await preflight_dynamic_agent(agent_id=task.dynamic_agent_id)
    except Exception:
        # Defensive: preflight() is contractually no-raise but if a future
        # code change regresses that we still don't want to nuke the task.
        logger.exception("[%s] Preflight raised unexpectedly", task_id)
        return

    # Re-read after preflight and after each conflicting write. Unrelated
    # edits can keep the acknowledgement; a changed prompt or agent cannot.
    for _ in range(3):
        refreshed = await store.get(task_id)
        if refreshed is None or ack_relevant_changed(task, refreshed):
            return
        try:
            refreshed_with_ack = await store.update(
                task_id, refreshed.model_copy(update={"last_ack": ack})
            )
        except TaskNotFoundError:
            return
        except TaskConflictError:
            continue
        break
    else:
        logger.warning("[%s] Preflight acknowledgement not saved after repeated concurrent edits", task_id)
        return
    logger.info(
        "[%s] Preflight ack persisted: status=%s routed_to=%s",
        task_id, ack.ack_status, ack.routed_to,
    )

    # Mirror the ack into the per-task chat thread so the operator sees
    # the supervisor's confirmation alongside the creation_intent message.
    await _safe_publish_preflight_ack(refreshed_with_ack, ack)


def schedule_preflight(task_id: str) -> None:
    """Fire-and-forget the background preflight coroutine.

    Wrapped here (instead of inline ``asyncio.create_task``) so the
    test suite can patch a single seam if it wants to disable the
    background work and assert the synchronous CRUD path independently.

    ``asyncio.create_task`` schedules onto whichever event loop is
    running at call time; the coroutine is just a callable in this
    module's namespace, so moving it here from ``routes/tasks.py``
    has no effect on which loop runs the body.
    """
    asyncio.create_task(_run_preflight_and_persist(task_id))


# ---------------------------------------------------------------------------
# Chat-history publishing helpers (spec #099 FR-007 — creation_intent +
# preflight_ack messages on the per-task chat thread)
# ---------------------------------------------------------------------------

async def publish_creation_intent_safely(task: TaskDefinition) -> None:
    """Best-effort publish of the creation_intent message. Never raises."""
    if isinstance(task.trigger, WebhookTrigger):
        return
    try:
        await get_chat_history_publisher().publish_creation_intent(task)
    except Exception:
        # Chat-history publishing is observability, not source of truth.
        # Same contract as the runner's _publish_safely.
        logger.exception("[%s] publish_creation_intent failed", task.id)


async def _safe_publish_preflight_ack(task: TaskDefinition, ack: Acknowledgement) -> None:
    """Best-effort publish of the preflight_ack message. Never raises."""
    if isinstance(task.trigger, WebhookTrigger):
        return
    try:
        await get_chat_history_publisher().publish_preflight_ack(
            task, ack.model_dump(mode="json")
        )
    except Exception:
        logger.exception("[%s] publish_preflight_ack failed", task.id)


def next_run_iso_for(task: TaskDefinition) -> str | None:
    """Return the persisted due time, independent of scheduler wakeups.

    Mongo projects the durable cursor into the non-persisted next_run_at
    field, so list responses need no additional per-task database query.
    """
    if not task.enabled or isinstance(task.trigger, WebhookTrigger) or task.next_run_at is None:
        return None
    return task.next_run_at.isoformat()
