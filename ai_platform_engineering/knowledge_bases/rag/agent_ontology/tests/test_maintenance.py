"""Manual ontology runs retain request admission until the background task exits."""
from contextlib import asynccontextmanager
from unittest.mock import Mock

from fastapi import BackgroundTasks, FastAPI
from fastapi.testclient import TestClient

from agent_ontology.maintenance import MaintenanceGate


def test_accepted_regeneration_keeps_writer_lease_through_background_work() -> None:
  events = []
  paused = False

  @asynccontextmanager
  async def admit_writer():
    events.append("admission")
    try:
      yield not paused
    finally:
      events.append("release")

  async def process() -> None:
    assert paused
    events.append("process")

  app = FastAPI()
  app.add_middleware(MaintenanceGate, storage=Mock(admit_writer=admit_writer))

  @app.post("/regenerate")
  async def regenerate(tasks: BackgroundTasks) -> None:
    nonlocal paused
    paused = True
    tasks.add_task(process)

  with TestClient(app) as client:
    accepted = client.post("/regenerate")
    assert accepted.status_code == 200
    assert events == ["admission", "process", "release"]
    denied = client.post("/regenerate")
    assert denied.status_code == 503
    assert events.count("process") == 1
