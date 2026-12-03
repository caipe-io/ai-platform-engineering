"""Serialize active-task admission across workers, including standalone MongoDB."""

import asyncio
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any
from uuid import uuid4

from pymongo.errors import DuplicateKeyError, PyMongoError

logger = logging.getLogger("autonomous_agents")


class TaskAdmissionError(Exception):
    def __init__(self, detail: str, status_code: int = 429) -> None:
        super().__init__(detail)
        self.status_code = status_code


@asynccontextmanager
async def admit_active_task(
    db: Any,
    tasks: Any,
    owner_id: str | None,
    limit: int,
    *,
    migrating: bool = False,
) -> AsyncIterator[None]:
    # Legacy unowned seeds have no user budget. Authenticated writes bind owner_id.
    if not owner_id:
        yield
        return
    locks = db.autonomous_task_admission_locks
    token = uuid4().hex
    try:
        await locks.insert_one({"_id": owner_id, "token": token})
    except DuplicateKeyError as exc:
        raise TaskAdmissionError("Another task activation is in progress for your account. Try again.", 409) from exc
    release = True
    try:
        if not migrating and await tasks.count_documents({"owner_id": owner_id, "enabled": {"$ne": False}}) >= limit:
            raise TaskAdmissionError(
                f"Your account has reached its active task limit ({limit}). "
                "Pause an active task or save this task with Enabled turned off."
            )
        try:
            yield
        except PyMongoError, asyncio.CancelledError:
            # A timeout/cancellation does not prove the Mongo write stopped.
            # Like resource mutation locks, retain ownership until verified recovery.
            release = False
            logger.exception("Active-task admission outcome uncertain for %s; lock %s retained", owner_id, token)
            raise
    finally:
        if release:
            try:
                await locks.delete_one({"_id": owner_id, "token": token})
            except PyMongoError:
                logger.exception("Could not release active-task admission lock %s for %s", token, owner_id)
