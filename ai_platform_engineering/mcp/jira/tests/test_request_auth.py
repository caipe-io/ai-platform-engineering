"""Exercise Jira authentication at the HTTP request boundary."""

import asyncio
import base64
import json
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
from models.jira.issue import JiraIssue
from models.jira.project import JiraProject
from tools.jira.issues import assign_issue, create_issue, get_issue, update_issue
from tools.jira.links import get_epic_issues
from tools.jira.users import get_current_user_account_id
from utils.field_discovery import FieldDiscovery

SHARED = {"X-Jira-Email": "shared@example.test", "X-Jira-API-Token": "shared-token"}
SITES = {"primary": "https://primary.example.test", "secondary": "https://secondary.example.test/"}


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


@pytest.fixture
def jira_sites(monkeypatch: pytest.MonkeyPatch, jira_http: Mock) -> Mock:
    """Approve two sites that both differ from the server default."""
    monkeypatch.setenv("ATLASSIAN_API_URL", "https://default.example.test")
    monkeypatch.setenv("JIRA_SITE_URLS", json.dumps(SITES))
    return jira_http


async def test_concurrent_calls_reach_their_selected_site(jira_sites: Mock) -> None:
    """Send one credential pair to every site through the real FastMCP HTTP transport."""
    server = FastMCP("example")
    server.tool()(get_issue)
    app = server.http_app(stateless_http=True, json_response=True)

    async def answer(request: httpx.Request) -> httpx.Response:
        await asyncio.sleep(0)
        assert base64.b64decode(request.headers["Authorization"].split()[1]) == b"shared@example.test:shared-token"
        assert "x-jira-site" not in request.headers
        return httpx.Response(200, json={"host": request.url.host})

    jira_sites.side_effect = answer
    async with app.router.lifespan_context(app), AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as session:

        async def call(index: int) -> None:
            site = ("default", "primary", "secondary")[index % 3]
            headers = {"Accept": "application/json, text/event-stream", **SHARED}
            if site != "default":
                headers["X-Jira-Site"] = site
            response = await session.post(
                "/mcp",
                headers=headers,
                json={
                    "id": index,
                    "jsonrpc": "2.0",
                    "method": "tools/call",
                    "params": {"name": "get_issue", "arguments": {"issue_key": f"EX-{index}"}},
                },
            )
            response.raise_for_status()
            issue = json.loads(response.json()["result"]["content"][0]["text"])
            assert issue == {
                "host": f"{site}.example.test",
                "browse_url": f"https://{site}.example.test/browse/EX-{index}",
            }

        await asyncio.gather(*(call(index) for index in range(12)))


@pytest.mark.parametrize("site", [None, "primary", "secondary"])
async def test_browse_links_match_the_selected_site(
    monkeypatch: pytest.MonkeyPatch, jira_sites: Mock, site: str | None,
) -> None:
    def answer(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/field"):
            return httpx.Response(200, json=[])
        return httpx.Response(200, json={"key": "EX-1", "issues": [{"key": "EX-1"}]})

    jira_sites.side_effect = answer
    set_headers(monkeypatch, Headers({**SHARED, **({"X-Jira-Site": site} if site else {})}))
    links = [
        json.loads(await get_issue("EX-1"))["browse_url"],
        (await create_issue("EX", "Example"))["browse_url"],
        json.loads(await update_issue("EX-1", {"summary": "Example"}))["browse_url"],
        json.loads(await assign_issue("EX-1"))["browse_url"],
        json.loads(await get_epic_issues("EX-1"))["issues"][0]["url"],
        JiraIssue.from_api_response({"key": "EX-1", "fields": {}}).browse_url,
        JiraProject(key="EX-1", name="Example").to_simplified_dict()["url"],
    ]
    host = f"{site or 'default'}.example.test"
    assert links == [f"https://{host}/browse/EX-1"] * 7
    assert {call.args[0].url.host for call in jira_sites.call_args_list} == {host}


@pytest.mark.parametrize(
    "selectors",
    [
        [""],
        [" "],
        ["unknown"],
        ["PRIMARY"],
        ["https://primary.example.test"],
        ["primary", "primary"],
        ["primary", "secondary"],
        ["primary, secondary"],
    ],
)
async def test_invalid_site_selector_sends_nothing(
    monkeypatch: pytest.MonkeyPatch, jira_sites: Mock, caplog: pytest.LogCaptureFixture, selectors: list[str],
) -> None:
    raw = Headers(SHARED).raw + [(b"x-jira-site", value.encode()) for value in selectors]
    set_headers(monkeypatch, Headers(raw=raw))
    ok, result = await client.make_api_request("rest/api/3/myself")
    assert not ok and "X-Jira-Site" in result["error"]
    # This tool tries several lookups, so it must not read their failures as "no issues".
    assert json.loads(await get_epic_issues("EX-1")) == {"success": False, "error": result["error"]}
    jira_sites.assert_not_called()
    assert client.browse_base_url() == ""
    assert "unknown" not in result["error"] + caplog.text and "https://" not in result["error"] + caplog.text


@pytest.mark.parametrize(
    "credentials",
    [
        {},
        {"X-CAIPE-Provider-Token": "provider-token"},
        {"X-Jira-Email": "shared@example.test"},
        {"X-Jira-API-Token": "shared-token"},
    ],
)
async def test_site_selector_requires_shared_credentials(
    monkeypatch: pytest.MonkeyPatch, jira_sites: Mock, credentials: dict[str, str],
) -> None:
    resolve = AsyncMock()
    monkeypatch.setattr(client, "resolve_oauth_base_url", resolve)
    set_headers(monkeypatch, Headers({**credentials, "X-Jira-Site": "secondary"}))
    ok, result = await client.make_api_request("rest/api/3/myself")
    assert not ok and "X-Jira-API-Token" in result["error"]
    jira_sites.assert_not_called()
    resolve.assert_not_awaited()


@pytest.mark.parametrize(
    "configured",
    [
        None,
        "",
        "not json",
        "[]",
        json.dumps({"primary": None}),
        json.dumps({"primary": ""}),
        json.dumps({"primary": "http://primary.example.test"}),
        json.dumps({"primary": "https://"}),
        json.dumps({"primary": "https://user@primary.example.test"}),
        json.dumps({"primary": "https://primary.example.test/jira"}),
        json.dumps({"primary": "https://primary.example.test?site=other"}),
        json.dumps({"primary": "https://primary.example.test#other"}),
        json.dumps({"primary": "https://primary.example.test:port"}),
        json.dumps({"primary": "https://primary.example.test:0"}),
        json.dumps({"primary": "https://primary.example.test:65536"}),
        json.dumps({"primary": "https://primary.example.test//"}),
        json.dumps({"primary": "https://primary example.test"}),
        json.dumps({"primary": "https://primary..example.test"}),
        json.dumps({**SITES, "": "https://secondary.example.test"}),
        json.dumps({**SITES, "https://primary.example.test": "https://secondary.example.test"}),
        json.dumps({"primary": "https://primary.example.test", "secondary": "http://secondary.example.test"}),
        '{"primary": "https://primary.example.test", "primary": "https://secondary.example.test"}',
    ],
)
async def test_unsafe_site_map_sends_nothing(
    monkeypatch: pytest.MonkeyPatch, jira_sites: Mock, configured: str | None,
) -> None:
    if configured is None:
        monkeypatch.delenv("JIRA_SITE_URLS")
    else:
        monkeypatch.setenv("JIRA_SITE_URLS", configured)
    set_headers(monkeypatch, Headers({**SHARED, "X-Jira-Site": "primary"}))
    ok, result = await client.make_api_request("rest/api/3/myself")
    assert not ok and "error" in result
    jira_sites.assert_not_called()
    assert client.browse_base_url() == ""

    set_headers(monkeypatch, Headers(SHARED))
    ok, _ = await client.make_api_request("rest/api/3/myself")
    assert ok
    assert jira_sites.call_args.args[0].url.host == "default.example.test"


@pytest.mark.parametrize("env", [
    {},
    {"ATLASSIAN_API_URL": "https://[invalid", "ATLASSIAN_EMAIL": "bot@example.test", "ATLASSIAN_TOKEN": "token"},
])
async def test_epic_issues_in_mock_mode_ignore_configuration(
    monkeypatch: pytest.MonkeyPatch, jira_http: Mock, env: dict[str, str]
) -> None:
    for name in ("ATLASSIAN_API_URL", "ATLASSIAN_EMAIL", "ATLASSIAN_TOKEN"):
        monkeypatch.delenv(name)
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setattr(client, "MCP_JIRA_MOCK_RESPONSE", True)
    assert "error" not in json.loads(await get_epic_issues("EX-1"))
    jira_http.assert_not_called()


@pytest.mark.parametrize("responses, error", [
    ([401, 401, 401], "API request failed: 401"),
    ([400, 403, 404], "API request failed: 400; API request failed: 403; API request failed: 404"),
    ([400, 200, 404], None),
    ([400, 400, 200], None),
])
async def test_epic_issues_reports_an_error_only_when_every_lookup_fails(
    jira_http: Mock, responses: list[int], error: str | None
) -> None:
    jira_http.side_effect = [httpx.Response(status, json={"issues": []}) for status in responses]
    result = json.loads(await get_epic_issues("EX-1"))
    if error:
        assert result == {"success": False, "error": error}
    else:
        assert result["total_issues"] == 0 and "No child issues found" in result["message"]


async def test_epic_issues_fall_back_past_an_unsupported_lookup(jira_http: Mock) -> None:
    jira_http.side_effect = [httpx.Response(400, json={}), httpx.Response(200, json={"issues": [{"key": "EX-2"}]})]
    result = json.loads(await get_epic_issues("EX-1"))
    assert [issue["key"] for issue in result["issues"]] == ["EX-2"] and "error" not in result


async def test_field_cache_is_separate_for_each_selected_site(monkeypatch: pytest.MonkeyPatch, jira_sites: Mock) -> None:
    discovery = FieldDiscovery()
    jira_sites.side_effect = lambda request: httpx.Response(200, json=[{
        "id": request.url.host, "custom": True, "schema": {"custom": discovery.EPIC_LINK_SCHEMA},
    }])
    for _ in range(2):
        for site in SITES:
            set_headers(monkeypatch, Headers({**SHARED, "X-Jira-Site": site}))
            assert await discovery.get_epic_link_field_id() == f"{site}.example.test"
    assert jira_sites.call_count == 2
