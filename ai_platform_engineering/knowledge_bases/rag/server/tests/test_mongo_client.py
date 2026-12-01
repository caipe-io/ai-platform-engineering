from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient

from server import restapi


def test_create_storage_uses_shared_mongo_adapter(monkeypatch) -> None:
  client = object()
  factory = Mock(return_value=client)
  monkeypatch.setattr(restapi, "MongoStorage", factory)
  assert restapi.create_storage() is client
  factory.assert_called_once_with()


def test_legacy_redis_migration_endpoint_is_retired(monkeypatch: pytest.MonkeyPatch) -> None:
  monkeypatch.delenv("RAG_WRITES_PAUSED", raising=False)
  client = TestClient(restapi.app)
  try:
    path = "/v1/admin/migrations/redis-to-mongo"
    assert client.get(path).status_code == 404
    assert client.post(path, json={}).status_code == 404
  finally:
    client.close()


def test_rag_write_pause_still_blocks_datasource_mutation(monkeypatch: pytest.MonkeyPatch) -> None:
  monkeypatch.setenv("RAG_WRITES_PAUSED", "true")
  client = TestClient(restapi.app)
  try:
    response = client.post("/v1/datasource", json={})
    assert response.status_code == 503
    assert response.json() == {"detail": "RAG writes are paused for maintenance"}
  finally:
    client.close()
