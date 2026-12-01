"""Publish terminal indexing outcomes to the CAIPE inbox."""

from __future__ import annotations

import os
from datetime import datetime
from typing import TYPE_CHECKING

import aiohttp
from pymongo.errors import PyMongoError

from common.metadata_storage import MetadataStorage
from common.utils import get_logger

if TYPE_CHECKING:
  from common.mongo_storage import MongoStorage

logger = get_logger(__name__)

# Partial indexing needs the same attention as a failed ingestion.
_OUTCOMES = {
  "completed": ("ingestion.completed", "Ingestion finished"),
  "completed_with_errors": ("ingestion.failed", "Ingestion finished with errors"),
  "failed": ("ingestion.failed", "Ingestion failed"),
}


def ingestion_notifications_configured() -> bool:
  return bool(os.getenv("NOTIFICATIONS_INTERNAL_TOKEN", "").strip() and os.getenv("NOTIFICATIONS_INTERNAL_URL", "").strip())


async def notify_ingestion_outcome(storage: MongoStorage, datasource_id: str | None, job_id: str, status: str, occurred_at: datetime) -> None:
  outcome = _OUTCOMES.get(status)
  token = os.getenv("NOTIFICATIONS_INTERNAL_TOKEN", "").strip()
  base_url = os.getenv("NOTIFICATIONS_INTERNAL_URL", "").strip()
  if not (datasource_id and outcome and token and base_url):
    return

  event_type, title = outcome
  summary = f"{title} for {datasource_id}"[:500]
  try:
    source = await MetadataStorage(storage).get_datasource_info(datasource_id)
    if source and source.name:
      summary = f"{source.name} · {title}"[:500]
  except (PyMongoError, ValueError, TypeError):
    logger.warning("Could not load the source label for ingestion job %s", job_id)
  payload = {
    "id": job_id,
    "version": 1,
    "type": event_type,
    "occurred_at": occurred_at.isoformat(),
    "resource": {"type": "ingestion_source", "id": datasource_id},
    "attempt_id": job_id,
    "data": {
      "status": status,
      "title": title,
      "summary": summary,
      "href": "/knowledge-bases/ingestion-sources",
    },
  }
  try:
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=2)) as client:
      async with client.post(
        f"{base_url.rstrip('/')}/api/internal/notifications/events",
        json=payload,
        headers={"Authorization": f"Bearer {token}"},
        allow_redirects=False,
      ) as response:
        if response.status != 202:
          logger.warning("Ingestion notification for job %s was rejected (HTTP %s)", job_id, response.status)
  except (aiohttp.ClientError, TimeoutError, ValueError):
    logger.warning("Could not publish ingestion notification for job %s", job_id)
