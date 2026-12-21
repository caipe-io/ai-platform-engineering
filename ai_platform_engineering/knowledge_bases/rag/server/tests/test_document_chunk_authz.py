"""Tests for per-datasource RBAC on document/chunk read endpoints.

Covers ``GET /v1/datasource/{datasource_id}/documents`` and
``GET /v1/chunk/{chunk_id:path}/content``. Both endpoints previously only
enforced the coarse READONLY role, letting any authenticated reader browse
or read chunk content for datasources their team does not own. They now call
``check_datasource_access`` (chunk content resolves the owning datasource
from the chunk's own Milvus record first).

The TestClient is used WITHOUT a ``with`` block so the app lifespan (Milvus /
Redis / Neo4j connections) is not triggered.
"""

from __future__ import annotations

from unittest.mock import AsyncMock, MagicMock
from urllib.parse import quote

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from common.models.rbac import Role, UserContext
from server import doc_acl, rbac, restapi
from server.query_service import VectorDBQueryService
from server.rbac import require_authenticated_user


def _user(role: str = Role.READONLY, subject: str = "primary-sub") -> UserContext:
    return UserContext(
        subject=subject,
        email="primary@example.com",
        role=role,
        is_authenticated=True,
        groups=[],
    )


def _allow():
    async def _ok(*args, **kwargs):
        return None

    return _ok


def _deny(status_code: int = 403, detail: str = "Access denied for this datasource"):
    async def _raise(*args, **kwargs):
        raise HTTPException(status_code=status_code, detail=detail)

    return _raise


@pytest.fixture
def client() -> TestClient:
    return TestClient(restapi.app, raise_server_exceptions=False)


@pytest.fixture(autouse=True)
def _wire(monkeypatch: pytest.MonkeyPatch):
    restapi.app.dependency_overrides[require_authenticated_user] = _user
    monkeypatch.setattr(restapi, "vector_db", MagicMock(), raising=False)
    monkeypatch.setattr(restapi, "vector_db_query_service", VectorDBQueryService(restapi.vector_db))
    monkeypatch.setattr(restapi, "authorize_search", AsyncMock(return_value=None))
    yield
    restapi.app.dependency_overrides.clear()


# ---------------------------------------------------------------------------
# GET /v1/datasource/{datasource_id}/documents
# ---------------------------------------------------------------------------


def test_list_documents_denied_returns_403_and_skips_query(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(restapi, "check_datasource_access", _deny(), raising=False)

    client = TestClient(restapi.app, raise_server_exceptions=False)
    response = client.get("/v1/datasource/secondary-ds/documents")

    assert response.status_code == 403
    restapi.vector_db.client.query.assert_not_called()


def test_list_documents_allowed_queries_milvus(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(restapi, "check_datasource_access", _allow(), raising=False)
    restapi.vector_db.client.query.return_value = []

    client = TestClient(restapi.app, raise_server_exceptions=False)
    response = client.get("/v1/datasource/primary-ds/documents")

    assert response.status_code == 200
    restapi.vector_db.client.query.assert_called_once()
    _, kwargs = restapi.vector_db.client.query.call_args
    assert "primary-ds" in kwargs["filter"]


def test_list_documents_passes_datasource_id_and_scope_to_check(monkeypatch: pytest.MonkeyPatch):
    calls = []

    async def _spy(user, datasource_id, scope):
        calls.append((datasource_id, scope))

    monkeypatch.setattr(restapi, "check_datasource_access", _spy, raising=False)
    restapi.vector_db.client.query.return_value = []

    client = TestClient(restapi.app, raise_server_exceptions=False)
    client.get("/v1/datasource/primary-ds/documents")

    assert calls == [("primary-ds", "read")]


def test_list_documents_allowed_via_real_helper_when_openfga_grants_access(monkeypatch: pytest.MonkeyPatch):
    """A caller is allowed through the REAL check_datasource_access helper when
    OpenFGA grants the per-datasource relation (no monkeypatch of the check
    itself — only the underlying OpenFGA call)."""
    restapi.app.dependency_overrides[require_authenticated_user] = lambda: _user(role=Role.ADMIN)
    monkeypatch.setenv("OPENFGA_HTTP", "http://openfga")

    async def _grant(*args, **kwargs):
        return True

    monkeypatch.setattr(rbac, "_openfga_check_data_source", _grant, raising=False)
    restapi.vector_db.client.query.return_value = []

    client = TestClient(restapi.app, raise_server_exceptions=False)
    response = client.get("/v1/datasource/primary-ds/documents")

    assert response.status_code == 200


# ---------------------------------------------------------------------------
# GET /v1/chunk/{chunk_id:path}/content
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("acl_enabled", [False, True])
def test_missing_and_restricted_chunks_have_identical_responses(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, acl_enabled: bool
) -> None:
    monkeypatch.setattr(doc_acl, "DOC_ACL_TAGS_ENABLED", acl_enabled)
    monkeypatch.setenv("OPENFGA_HTTP", "https://example.test")
    monkeypatch.delenv("CAIPE_UNSAFE_RBAC_BYPASS", raising=False)
    check = AsyncMock(return_value=False)
    monkeypatch.setattr(rbac, "_openfga_check_data_source", check)
    monkeypatch.setattr(rbac, "_openfga_check_org_admin", AsyncMock(return_value=False))
    restapi.vector_db.client.query.side_effect = [
        [],
        [{"id": "chunk-1", "text": "secret text", "datasource_id": "secondary-ds"}],
    ]

    missing = client.get("/v1/chunk/chunk-1/content")
    check.assert_not_awaited()
    denied = client.get("/v1/chunk/chunk-1/content")
    check.assert_awaited_once()

    assert missing.status_code == denied.status_code == 404
    assert missing.json() == {"detail": "Chunk not found"}
    assert missing.content == denied.content
    assert missing.headers["content-type"] == denied.headers["content-type"]


def test_chunk_search_denial_still_returns_403_before_lookup(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(restapi, "authorize_search", _deny(detail="Search denied"))

    response = client.get("/v1/chunk/chunk-1/content")

    assert response.status_code == 403
    restapi.vector_db.client.query.assert_not_called()


def test_chunk_authorization_outage_still_returns_503(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(restapi, "check_datasource_access", _deny(503, "Authorization unavailable"))
    restapi.vector_db.client.query.return_value = [
        {"id": "chunk-1", "text": "secret text", "datasource_id": "secondary-ds"}
    ]

    response = client.get("/v1/chunk/chunk-1/content")

    assert response.status_code == 503
    assert "secret text" not in response.text


def test_get_chunk_content_allowed_returns_text(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(restapi, "check_datasource_access", _allow(), raising=False)
    restapi.vector_db.client.query.return_value = [
        {"id": "chunk-1", "text": "hello world", "datasource_id": "primary-ds"}
    ]

    client = TestClient(restapi.app, raise_server_exceptions=False)
    response = client.get("/v1/chunk/chunk-1/content")

    assert response.status_code == 200
    assert response.json()["text_content"] == "hello world"


def test_get_chunk_content_resolves_datasource_id_from_chunk_metadata(monkeypatch: pytest.MonkeyPatch):
    calls = []

    async def _spy(user, datasource_id, scope):
        calls.append((datasource_id, scope))

    monkeypatch.setattr(restapi, "check_datasource_access", _spy, raising=False)
    restapi.vector_db.client.query.return_value = [
        {"id": "chunk-1", "text": "hello world", "datasource_id": "primary-ds"}
    ]

    client = TestClient(restapi.app, raise_server_exceptions=False)
    client.get("/v1/chunk/chunk-1/content")

    assert calls == [("primary-ds", "read")]
    _, kwargs = restapi.vector_db.client.query.call_args
    assert "datasource_id" in kwargs["output_fields"]

@pytest.mark.parametrize("acl_enabled", [False, True])
def test_chunk_id_is_bound_separately_from_acl(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, acl_enabled: bool
) -> None:
    monkeypatch.setattr(doc_acl, "DOC_ACL_TAGS_ENABLED", acl_enabled)
    monkeypatch.setattr(restapi, "check_datasource_access", _allow())
    chunk_id = 'folder/record" OR id != "other_chunk_1'
    restapi.vector_db.client.query.return_value = [
        {"id": chunk_id, "text": "example", "datasource_id": "primary-ds"}
    ]

    response = client.get(f"/v1/chunk/{quote(chunk_id, safe='')}/content")

    assert response.status_code == 200
    assert response.json()["id"] == chunk_id
    kwargs = restapi.vector_db.client.query.call_args.kwargs
    assert kwargs["filter_params"] == {"chunk_id": chunk_id}
    expected = "id == {chunk_id}"
    if acl_enabled:
        expected += ' AND (metadata["acl_tags"] in ["__public__"])'
    assert kwargs["filter"] == expected


def test_chunk_lookup_does_not_expose_database_errors(client: TestClient) -> None:
    restapi.vector_db.client.query.side_effect = RuntimeError("internal query details")
    response = client.get("/v1/chunk/example/content")
    assert response.status_code == 500
    assert "internal query details" not in response.text


@pytest.mark.parametrize("field", ["id", "unknown_field", "metadata.invalid-key"])
def test_query_rejects_invalid_filter_without_leaking_schema(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, field: str
) -> None:
    monkeypatch.setattr(restapi, "inject_kb_filter", AsyncMock(return_value=False))
    response = client.post("/v1/query", json={"query": "example", "filters": {field: "sample"}})
    assert response.status_code == 400
    assert response.json() == {"detail": "Invalid search filter"}
    restapi.vector_db.asimilarity_search_with_score.assert_not_called()
