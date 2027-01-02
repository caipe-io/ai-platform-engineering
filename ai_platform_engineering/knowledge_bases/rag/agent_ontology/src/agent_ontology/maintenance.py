"""Track ontology writes through completion of the response's background tasks."""

from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from common.mongo_storage import MongoStorage


class MaintenanceGate:
  def __init__(self, app: ASGIApp, storage: MongoStorage) -> None:
    self.app = app
    self.storage = storage

  async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
    if scope["type"] != "http" or scope["method"] not in {"POST", "PUT", "PATCH", "DELETE"}:
      await self.app(scope, receive, send)
      return
    # A response can acknowledge regeneration before its background task starts.
    async with self.storage.admit_writer() as allowed:
      if allowed:
        await self.app(scope, receive, send)
      else:
        await JSONResponse(status_code=503, content={"detail": "RAG writes are paused for maintenance"})(scope, receive, send)
