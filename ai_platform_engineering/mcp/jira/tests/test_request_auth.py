"""Exercise Jira authentication at the HTTP request boundary."""

import asyncio
import base64
import logging
from functools import partial
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
from fastmcp import FastMCP
from fastmcp.server import dependencies
from httpx import AsyncClient
from starlette.datastructures import Headers
from starlette.requests import Request

from api import client
from tools.jira.users import get_current_user_account_id
from utils.field_discovery import FieldDiscovery


@pytest.fixture
def jira_http(monkeypatch: pytest.MonkeyPatch) -> Mock:
    """Capture outbound requests without contacting Jira or OAuth discovery."""
    monkeypatch.setattr(client, "MCP_JIRA_MOCK_RESPONSE", False)
    monkeypatch.setenv("ATLASSIAN_API_URL", "https://primary.example.test")
    monkeypatch.setenv("ATLASSIAN_EMAIL", "default@example.test")
    monkeypatch.setenv("ATLASSIAN_TOKEN", "default-token")
    request = Mock(return_value=httpx.Response(200, json={"accountId": "test-user"}))
    transport = httpx.MockTransport(request)
    monkeypatch.setattr(httpx, "AsyncClient", partial(httpx.AsyncClient, transport=transport))
    return request


def set_headers(monkeypatch: pytest.MonkeyPatch, headers: Headers) -> None:
    request = Request({"type": "http", "headers": headers.raw})
    monkeypatch.setattr(dependencies, "get_http_request", lambda: request)


@pytest.mark.asyncio
async def test_shared_credentials_are_request_scoped(
    monkeypatch: pytest.MonkeyPatch,
    jira_http: Mock,
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.DEBUG, logger="jira_mcp")
    resolve = AsyncMock(return_value="https://secondary.example.test")
    monkeypatch.setattr(client, "resolve_oauth_base_url", resolve)
    caller = {"Authorization": "Bearer test.caller.signature"}
    shared = {"X-Jira-Email": " shared@example.test ", "X-Jira-API-Token": " shared-token "}
    provider = {"X-CAIPE-Provider-Token": "provider-token"}

    for headers, expected in [
        (shared, b"shared@example.test:shared-token"),
        ({**shared, **provider}, b"shared@example.test:shared-token"),
        ({}, b"default@example.test:default-token"),
    ]:
        set_headers(monkeypatch, Headers({**caller, **headers}))
        assert await get_current_user_account_id() == "test-user"
        request = jira_http.call_args.args[0]
        assert str(request.url) == "https://primary.example.test/rest/api/3/myself"
        assert request.headers["Authorization"] == "Basic " + base64.b64encode(expected).decode()
        assert not request.headers.keys() & {"x-jira-email", "x-jira-api-token", "x-caipe-provider-token"}
        assert request.headers["Authorization"] not in caplog.text

    resolve.assert_not_awaited()
    set_headers(monkeypatch, Headers({**caller, **provider}))
    assert await get_current_user_account_id() == "test-user"
    resolve.assert_awaited_once_with("provider-token", timeout=30)
    request = jira_http.call_args.args[0]
    assert str(request.url) == "https://secondary.example.test/rest/api/3/myself"
    assert request.headers["Authorization"] == "Bearer provider-token"
    assert jira_http.call_count == 4
    assert "shared-token" not in caplog.text
    assert "shared@example.test" not in caplog.text


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("emails", "tokens"),
    [
        ([], ["shared-token"]),
        (["shared@example.test"], []),
        ([" "], ["shared-token"]),
        (["shared@example.test"], [""]),
        ([""], [""]),
        (["shared@example.test", "other@example.test"], ["shared-token"]),
        (["shared@example.test"], ["shared-token", "other-token"]),
        (["shared:other@example.test"], ["shared-token"]),
        (["shared@example.test"], ["shared-token, other-token"]),
    ],
)
async def test_invalid_shared_credentials_never_fall_back(
    monkeypatch: pytest.MonkeyPatch,
    jira_http: Mock,
    caplog: pytest.LogCaptureFixture,
    emails: list[str],
    tokens: list[str],
) -> None:
    raw = [(b"x-jira-email", value.encode()) for value in emails]
    raw.extend((b"x-jira-api-token", value.encode()) for value in tokens)
    raw.append((b"x-caipe-provider-token", b"provider-token"))
    set_headers(monkeypatch, Headers(raw=raw))
    ok, result = await client.make_api_request("rest/api/3/myself")
    assert not ok
    assert "X-Jira-Email" in result["error"] and "X-Jira-API-Token" in result["error"]
    jira_http.assert_not_called()
    for value in emails + tokens:
        if value.strip():
            assert value not in str(result) + caplog.text


@pytest.mark.asyncio
async def test_concurrent_http_calls_keep_their_own_identity(jira_http: Mock) -> None:
    """Run the real FastMCP HTTP transport in process with a simulated upstream."""
    server = FastMCP("example")
    server.tool()(get_current_user_account_id)
    app = server.http_app(stateless_http=True, json_response=True)

    async def identify(request: httpx.Request) -> httpx.Response:
        scheme, encoded = request.headers["Authorization"].split()
        assert scheme == "Basic"
        email, token = base64.b64decode(encoded).decode().split(":")
        identity = email.split("@")[0]
        assert token == f"{identity}-token"
        return httpx.Response(200, json={"accountId": identity})

    jira_http.side_effect = identify
    async with app.router.lifespan_context(app), AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as session:

        async def call(index: int) -> None:
            identity = "default" if index % 3 == 0 else f"example-{index}"
            headers = {"Accept": "application/json, text/event-stream"}
            if identity != "default":
                headers["X-Jira-Email"] = f"{identity}@example.test"
                headers["X-Jira-API-Token"] = f"{identity}-token"
            response = await session.post(
                "/mcp",
                headers=headers,
                json={
                    "id": index,
                    "jsonrpc": "2.0",
                    "method": "tools/call",
                    "params": {"name": "get_current_user_account_id", "arguments": {}},
                },
            )
            response.raise_for_status()
            assert response.json()["result"]["content"][0]["text"] == identity

        await asyncio.gather(*(call(index) for index in range(12)))


@pytest.mark.parametrize("url", ["http://127.0.0.1:8080", "https://user@primary.example.test"])
async def test_shared_auth_rejects_unsafe_destination(
    monkeypatch: pytest.MonkeyPatch, jira_http: Mock, url: str,
) -> None:
    monkeypatch.setenv("ATLASSIAN_API_URL", url)
    set_headers(monkeypatch, Headers({"X-Jira-Email": "user@example.test", "X-Jira-API-Token": "test-token"}))
    ok, error = await client.make_api_request("rest/api/3/myself")
    assert not ok and "HTTPS" in error["error"]
    jira_http.assert_not_called()


async def test_field_cache_enforces_identity_and_site(monkeypatch: pytest.MonkeyPatch, jira_http: Mock) -> None:
    discovery = FieldDiscovery()
    monkeypatch.delenv("ATLASSIAN_OAUTH_CLOUD_ID", raising=False)
    shared = {"X-Jira-Email": "user@example.test", "X-Jira-API-Token": "test-token"}

    def fields(name: str) -> httpx.Response:
        return httpx.Response(200, json=[{
            "id": name, "name": name, "custom": True, "schema": {"custom": discovery.EPIC_LINK_SCHEMA},
        }])

    jira_http.return_value = fields("restricted")
    set_headers(monkeypatch, Headers(shared))
    assert await discovery.get_epic_link_field_id() == "restricted"
    assert await discovery.get_epic_link_field_id() == "restricted"
    jira_http.assert_called_once()

    set_headers(monkeypatch, Headers({"X-Jira-Email": "user@example.test"}))
    with pytest.raises(ValueError, match="X-Jira-API-Token"):
        await discovery.get_custom_fields()
    with pytest.raises(ValueError):
        discovery.get_cached_field_count()
    jira_http.assert_called_once()

    for index, headers in enumerate([
        {**shared, "X-Jira-Email": "other@example.test"},
        {**shared, "X-Jira-API-Token": "rotated"},
        {},
        {"X-CAIPE-Provider-Token": "test-provider"},
    ]):
        if "X-CAIPE-Provider-Token" in headers:
            monkeypatch.setenv("ATLASSIAN_OAUTH_CLOUD_ID", "test-site")
        set_headers(monkeypatch, Headers(headers))
        jira_http.return_value = fields(str(index))
        assert discovery.get_cached_field_count() == 0
        assert await discovery.get_epic_link_field_id() == str(index)

    set_headers(monkeypatch, Headers(shared))
    monkeypatch.delenv("ATLASSIAN_OAUTH_CLOUD_ID")
    assert await discovery.get_epic_link_field_id() == "restricted"
    jira_http.return_value = httpx.Response(403, json={"error": "denied"})
    with pytest.raises(RuntimeError, match="field metadata"):
        await discovery.refresh_cache()
    assert discovery.get_cached_field_count() == 0
    jira_http.return_value = fields("first")
    assert await discovery.get_epic_link_field_id() == "first"
    monkeypatch.setenv("ATLASSIAN_API_URL", "https://secondary.example.test")
    jira_http.return_value = fields("second")
    assert await discovery.get_epic_link_field_id() == "second"
