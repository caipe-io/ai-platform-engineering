from unittest.mock import AsyncMock, MagicMock, Mock

import httpx
import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from dynamic_agents.auth import authz
from dynamic_agents.auth.token_context import current_user_token
from dynamic_agents.routes import files
from dynamic_agents.services.mongo import get_mongo_service


@pytest.mark.parametrize(("method", "path", "expected_action"), [
    ("GET", "/files/list", "read"),
    ("GET", "/files/content", "read"),
    ("PUT", "/files/content", "write"),
    ("DELETE", "/files/content", "write"),
    ("DELETE", "/files/namespace", "delete"),
])
def test_file_routes_gate_storage_before_access(
    monkeypatch: pytest.MonkeyPatch, method: str, path: str, expected_action: str,
) -> None:
    app = FastAPI()
    app.include_router(files.router)
    app.dependency_overrides[get_mongo_service] = lambda: object()
    authorize = AsyncMock(side_effect=HTTPException(403, "Access denied"))
    monkeypatch.setattr(files, "require_file_namespace_access", authorize)
    namespace = ["example-agent", "example-conversation", "filesystem"]
    with TestClient(app) as client:
        response = client.request(
            method, path,
            params={"fs_namespace": '["example-agent","example-conversation","filesystem"]', "path": "/example.txt"},
            json={"fs_namespace": namespace, "path": "/example.txt", "content": "Example"} if method == "PUT" else None,
        )
    assert response.status_code == 403
    authorize.assert_awaited_once_with(tuple(namespace), expected_action)


async def test_file_authorization_requires_a_verified_bearer() -> None:
    with pytest.raises(HTTPException) as denied:
        await files.require_file_namespace_access(("example-agent", "example-conversation", "filesystem"), "read")
    assert denied.value.status_code == 401


async def test_file_authorization_uses_the_bearer_and_gateway_decision(monkeypatch: pytest.MonkeyPatch) -> None:
    client = MagicMock()
    client.__aenter__.return_value = client
    resolved = ["example-agent", "example-storage-thread", "filesystem"]
    client.post = AsyncMock(return_value=httpx.Response(200, json={"namespace": resolved}))
    monkeypatch.setattr(authz.httpx, "AsyncClient", Mock(return_value=client))
    monkeypatch.setenv("AUTHZ_SERVICE_URL", "https://gateway.example.test")
    namespace = ("example-agent", "example-conversation", "filesystem")
    token = current_user_token.set("example-verified-token")
    try:
        assert await files.require_file_namespace_access(namespace, "write") == tuple(resolved)
    finally:
        current_user_token.reset(token)
    client.post.assert_awaited_once_with(
        "https://gateway.example.test/api/authz/v1/file-namespace",
        headers={"Authorization": "Bearer example-verified-token"},
        json={"namespace": namespace, "action": "write"},
    )


async def test_file_reads_use_the_authorized_storage_namespace(monkeypatch: pytest.MonkeyPatch) -> None:
    logical_namespace = ("example-agent", "example-conversation", "filesystem")
    storage_namespace = ("example-agent", "example-storage-thread", "filesystem")
    authorize = AsyncMock(return_value=storage_namespace)
    monkeypatch.setattr(files, "require_file_namespace_access", authorize)
    store = Mock()
    store.search.return_value = []
    monkeypatch.setattr(files, "_get_db", Mock())
    monkeypatch.setattr(files, "_get_gridfs_store", Mock(return_value=store))
    await files.list_files('["example-agent","example-conversation","filesystem"]', Mock())
    authorize.assert_awaited_once_with(logical_namespace, "read")
    store.search.assert_called_once_with(storage_namespace, limit=1000)
