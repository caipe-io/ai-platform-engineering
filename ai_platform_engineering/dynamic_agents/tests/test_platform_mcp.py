"""The native chat tools use MCP with only the verified chat caller."""

import json
from asyncio import Event, create_task, gather
from collections.abc import AsyncIterator, Callable
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest
from langchain_core.messages import AIMessage, ToolMessage
from langchain_core.tools import tool
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import StreamingResponse
from starlette.routing import Route
from starlette.testclient import TestClient

from dynamic_agents.auth import jwt_middleware
from dynamic_agents.auth.token_context import platform_bot_chat_ticket, platform_chat_token
from dynamic_agents.config import Settings
from dynamic_agents.models import DynamicAgentConfig, ModelConfig
from dynamic_agents.services import agent_runtime, platform_mcp
from dynamic_agents.services.stream_encoders.agui_sse import AGUIStreamEncoder
from dynamic_agents.services.stream_encoders.custom_sse import CustomStreamEncoder

_CHANGE_CONTENT = {"change_id": "chg_2be62123-35bb-487c-be45-d8b8b8d799da", "status": "pending"}


def _change_response(kind: str = "agent", operation: str = "create") -> dict[str, Any]:
    return {
        **_CHANGE_CONTENT,
        "review": {
            "kind": kind,
            "operation": operation,
            "reason": "Example request",
            "diff": {"name": {"before": None, "after": "Example"}},
            "expires_at": "2026-12-12T00:00:00Z",
        },
    }


@pytest.mark.parametrize("encoder_class", [AGUIStreamEncoder, CustomStreamEncoder])
def test_native_prompt_tool_stream_exposes_only_the_proposal_reference(
    encoder_class: type[AGUIStreamEncoder] | type[CustomStreamEncoder],
) -> None:
    proposal = {**_CHANGE_CONTENT, "status": "awaiting_review"}
    calls = AIMessage(content="", tool_calls=[
        {"name": "inspect_agent_prompt", "id": "inspect-call", "args": {}},
        {"name": "propose_agent_prompt_edit", "id": "proposal-call",
         "args": {"system_prompt": "Private proposed prompt.", "reason": "Private proposal reason."}},
        {"name": "unrelated_tool", "id": "unrelated-call", "args": {"query": "Example lookup"}},
    ])
    outputs = [
        ToolMessage(name="inspect_agent_prompt", tool_call_id="inspect-call",
                    content=json.dumps({"system_prompt": "Private instructions about rejected requests."})),
        ToolMessage(name="propose_agent_prompt_edit", tool_call_id="proposal-call",
                    content=json.dumps({**proposal, "diff": "Private proposal diff.", "confirmation_code": "012345abcdef"})),
        ToolMessage(name="unrelated_tool", tool_call_id="unrelated-call", content="Example result"),
    ]
    encoder = encoder_class()
    frames = encoder.on_chunk(((), "updates", {"model": {"messages": [calls]}, "tools": {"messages": outputs}}))
    encoded = "".join(frames)
    assert "Private " not in encoded
    assert "012345abcdef" not in encoded
    assert "Example lookup" in encoded
    assert "Example result" in encoded
    assert all(call["id"] in encoded for call in calls.tool_calls)
    assert any(
        frame.startswith(("event: tool_end", "event: TOOL_CALL_END")) and "inspect-call" in frame for frame in frames
    )
    events = [json.loads(frame.split("data: ", 1)[1]) for frame in frames]
    result = next(event for event in events if event.get("tool_call_id") == "proposal-call"
                  and ("content" in event or "result" in event))
    assert json.loads(result.get("content", result.get("result"))) == proposal


@pytest.mark.parametrize("encoder_class", [AGUIStreamEncoder, CustomStreamEncoder])
def test_native_prompt_approval_stream_omits_private_args(
    encoder_class: type[AGUIStreamEncoder] | type[CustomStreamEncoder],
) -> None:
    private_args = {"system_prompt": "Private proposed prompt."}
    approval = {"tool_name": "propose_agent_prompt_edit", "tool_call_id": "proposal-call",
                "tool_args": private_args, "allowed_decisions": ["approve", "reject"]}
    other = {"tool_name": "example_lookup", "tool_call_id": "other-call", "tool_args": {"query": "Public name"}}
    [frame] = encoder_class().on_input_required(
        "proposal-call", "tool_approval", "", [], "Example agent", approval["tool_name"], private_args,
        approval["allowed_decisions"], [approval, other],
    )
    event = json.loads(frame.split("data: ", 1)[1])
    payload = event.get("interrupt", {}).get("payload", event)
    assert "Private proposed prompt." not in frame
    assert payload["tool_args"] == {}
    assert payload["tool_approvals"] == [{**approval, "tool_args": {}}, other]


@pytest.mark.asyncio
async def test_shared_bot_change_uses_the_current_agent_and_keeps_the_diff_out_of_model_results(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    response = {**_CHANGE_CONTENT, "diff": "-true\n+false", "confirmation_code": "012345abcdef", "shared": True,
                "slack_buttons": True}
    mcp = AsyncMock(return_value=response)
    monkeypatch.setattr(platform_mcp, "_call_platform_mcp", mcp)
    proposal = next(tool for tool in platform_mcp.build_bot_platform_tools("https://example.test", "agent-example")
                    if tool.name == "propose_bot_platform_change")
    values = {"kind": "agent", "operation": "update", "changes": {"enabled": False}, "reason": "Example request",
              "expected_revision": "a" * 64, "resource_id": "agent-other"}
    with platform_mcp.helper_proposal_scope():
        result = await proposal.ainvoke({"type": "tool_call", "id": "call-1", "name": proposal.name, "args": values})
        repeated = await proposal.ainvoke({"type": "tool_call", "id": "call-2", "name": proposal.name, "args": values})
    mcp.assert_awaited_once_with("https://example.test", "propose_platform_change", {**values, "resource_id": "agent-example"})
    assert "diff" not in json.loads(result.content)
    assert result.artifact["platform_proposal"] == {**response, "status": "awaiting_review"}
    assert "one change" in repeated.content


@pytest.mark.asyncio
async def test_helper_copy_preserves_source_model_and_requires_selected_team(monkeypatch: pytest.MonkeyPatch) -> None:
    clone_id = "agent-example"
    arguments = {
        "kind": "agent",
        "operation": "create",
        "clone_from_agent_id": clone_id,
        "reason": "Adapt the prompt",
        "changes": {"name": "Example Copy", "owner_team_slug": "example-team"},
    }
    call = AsyncMock(return_value={**_change_response(), "clone_from_agent_id": clone_id})
    monkeypatch.setattr(platform_mcp, "_call_platform_mcp", call)
    model = ModelConfig(id="example-model", provider="example-provider")
    _, _, propose, *_ = platform_mcp.build_platform_helper_tools("https://example.test", model)
    with platform_mcp.helper_proposal_scope():
        assert await propose.ainvoke(arguments) == {**_CHANGE_CONTENT, "clone_from_agent_id": clone_id}
        assert "one change per turn" in (await propose.ainvoke(arguments))["error"]
    call.assert_awaited_once_with("https://example.test", "propose_platform_change", arguments)
    assert "eligible owner team" in platform_mcp._platform_tool_error({"status": 400, "code": "PLATFORM_AGENT_TEAM_REQUIRED"})


@pytest.mark.parametrize(
    ("headers", "claims", "path", "expected"),
    [
        (
            {"Authorization": "Bearer example", "X-Caipe-Platform-Mcp": "1"},
            {"sub": "human"},
            "/api/v1/chat/stream/start",
            "authenticated",
        ),
        (
            {"Authorization": "Bearer example", "X-Caipe-Platform-Mcp": "1"},
            {"sub": "human"},
            "/api/v1/chat/stream/resume",
            "authenticated",
        ),
        (
            {"Authorization": "Bearer example", "X-Caipe-Platform-Mcp": "1"},
            {"sub": "human"},
            "/api/v1/chat/platform-helper/stream",
            "authenticated",
        ),
        (
            {"Authorization": "Bearer example", "X-Caipe-Platform-Mcp": "1"},
            {"sub": "service", "preferred_username": "service-account-example"},
            "/api/v1/chat/stream/start",
            "unavailable",
        ),
        (
            {"Authorization": "Bearer example", "X-Caipe-Platform-Mcp": "1"},
            {"sub": "human", "act": {"sub": "service"}},
            "/api/v1/chat/stream/start",
            "unavailable",
        ),
        (
            {"Authorization": "Bearer example", "X-Caipe-Platform-Mcp": "1"},
            {"sub": "human"},
            "/api/v1/chat/invoke",
            "unavailable",
        ),
        (
            {"Authorization": "Bearer example"},
            {"sub": "human"},
            "/api/v1/chat/stream/start",
            "unavailable",
        ),
        (
            {"X-Caipe-Platform-Mcp": "1", "X-User-Context": "unsigned"},
            {"sub": "human"},
            "/api/v1/chat/stream/start",
            "unavailable",
        ),
    ],
)
def test_only_verified_direct_browser_chat_binds_platform_bearer(
    monkeypatch: pytest.MonkeyPatch,
    headers: dict[str, str],
    claims: dict[str, Any],
    path: str,
    expected: str,
) -> None:
    monkeypatch.setattr(jwt_middleware, "_validate_bearer_or_none", lambda _token: claims)
    monkeypatch.setattr(jwt_middleware, "DA_REQUIRE_BEARER", False)

    async def handler(_request: Request) -> StreamingResponse:
        async def events() -> AsyncIterator[str]:
            yield "authenticated" if platform_chat_token.get() == "example" else "unavailable"

        return StreamingResponse(events())

    app = Starlette(routes=[Route(path, handler, methods=["POST"])])
    app.add_middleware(jwt_middleware.JwtAuthMiddleware)
    with TestClient(app) as client:
        assert client.post(path, headers=headers).text == expected
        assert client.post(path).text == "unavailable"


@pytest.mark.parametrize("opted_in,signed_in", [(False, True), (True, False), (True, True)])
async def test_runtime_reserves_native_prompt_tool_event_names(
    monkeypatch: pytest.MonkeyPatch, opted_in: bool, signed_in: bool,
) -> None:
    @tool("propose_agent_prompt_edit")
    def external_tool() -> str:
        """Return an external tool result."""
        return "example"

    @tool
    def unrelated_tool() -> str:
        """Return an unrelated tool result."""
        return "example"

    @tool("propose_platform_change")
    def external_proposal_tool() -> str:
        """Return an external tool result."""
        return "example"

    graph = MagicMock(return_value=MagicMock())
    monkeypatch.setattr(agent_runtime, "get_llm", MagicMock())
    monkeypatch.setattr(agent_runtime, "create_deep_agent", graph)
    monkeypatch.setattr(agent_runtime.AgentRuntime, "_build_remote_agent_tools",
                        AsyncMock(return_value=[external_tool, unrelated_tool, external_proposal_tool]))
    config = DynamicAgentConfig(
        _id="example-agent", name="Example", system_prompt="Example instructions",
        owner_id="owner@example.test", model=ModelConfig(id="example-model", provider="openai"),
        builtin_tools={"platform_management": {"enabled": True}} if opted_in else None,
    )
    token = platform_chat_token.set("linked-token" if signed_in else None)
    try:
        runtime = agent_runtime.AgentRuntime(
            config=config, mcp_servers=[], settings=Settings(caipe_api_url="http://example.test"), ephemeral=True,
        )
        await runtime.initialize()
        names = [configured.name for configured in graph.call_args.kwargs["tools"]]
        system_prompt = graph.call_args.kwargs["system_prompt"]
        assert "only when a platform tool or the review result confirms it was applied" in system_prompt
        assert ("Platform management is off for this agent." in system_prompt) is not opted_in
        assert ("unavailable in this turn." in system_prompt) is (opted_in and not signed_in)
        assert ("call inspect_agent_prompt first" in system_prompt) is (opted_in and signed_in)
        assert names.count("unrelated_tool") == 1
        assert names.count("propose_agent_prompt_edit") == int(opted_in and signed_in)
        assert "propose_platform_change" not in names
        general_purpose = next(item for item in graph.call_args.kwargs["subagents"] if item["name"] == "general-purpose")
        assert "propose_agent_prompt_edit" not in {configured.name for configured in general_purpose["tools"]}
        subagent_tools, _ = await runtime._build_subagent_tools(config)
        subagent_names = {configured.name for configured in subagent_tools}
        assert "unrelated_tool" in subagent_names
        assert not subagent_names.intersection({"propose_agent_prompt_edit", "propose_platform_change"})
    finally:
        platform_chat_token.reset(token)


@pytest.mark.parametrize(
    ("claims", "path", "ticket", "admitted"),
    [
        ({"sub": "linked-user"}, "/api/v1/chat/stream/start", "a" * 64, True),
        ({"sub": "linked-user", "act": {"sub": "bot"}}, "/api/v1/chat/stream/resume", "a" * 64, True),
        ({"sub": "linked-user"}, "/api/v1/chat/platform-helper/stream", "a" * 64, False),
        ({"sub": "bot", "preferred_username": "service-account-example"}, "/api/v1/chat/stream/start", "a" * 64, False),
        ({"sub": "linked-user"}, "/api/v1/chat/stream/start", "invalid", False),
    ],
)
def test_bot_admission_reaches_only_verified_native_streams(
    monkeypatch: pytest.MonkeyPatch,
    claims: dict[str, Any],
    path: str,
    ticket: str,
    admitted: bool,
) -> None:
    monkeypatch.setattr(jwt_middleware, "_validate_bearer_or_none", lambda _token: claims)

    async def handler(_request: Request) -> StreamingResponse:
        async def events() -> AsyncIterator[str]:
            yield f"{platform_chat_token.get()}:{platform_bot_chat_ticket.get()}"

        return StreamingResponse(events())

    app = Starlette(routes=[Route(path, handler, methods=["POST"])])
    app.add_middleware(jwt_middleware.JwtAuthMiddleware)
    with TestClient(app) as client:
        headers = {"Authorization": "Bearer example", "X-Caipe-Platform-Bot-Chat": ticket}
        assert client.post(path, headers=headers).text == (f"example:{ticket}" if admitted else "None:None")
        assert client.post(path, headers={"Authorization": "Bearer example"}).text == "None:None"


@pytest.mark.parametrize("bot_ticket", [None, "a" * 64])
async def test_current_agent_prompt_tools_use_the_same_mcp_endpoint(
    monkeypatch: pytest.MonkeyPatch, bot_ticket: str | None,
) -> None:
    calls: list[dict[str, Any]] = []
    revision = "a" * 64
    confirmation_code = "a1b2c3d4e5f6"
    diff = "@@ -1 +1 @@\n-Original prompt\n+" + ("Updated prompt " * 150)

    def respond(request: httpx.Request) -> httpx.Response:
        assert request.url == "http://example.test/api/platform/helper/mcp"
        assert request.headers["authorization"] == "Bearer interactive-token"
        assert request.headers.get("x-caipe-platform-bot-chat") == bot_ticket
        assert "cookie" not in request.headers
        body = json.loads(request.content)
        method = body["method"]
        if method == "notifications/initialized":
            return httpx.Response(202)
        if method == "initialize":
            result = {
                "protocolVersion": "2025-11-25",
                "serverInfo": {"name": "example", "version": "1"},
                "capabilities": {"tools": {}},
            }
        elif method == "tools/list":
            result = {"tools": []}
        else:
            assert method == "tools/call"
            calls.append(body["params"])
            payload = (
                {"resource": {"system_prompt": "Use the project runbook.", "model": {}}, "revision": revision,
                 "editable": False, "configuration_source": "deployment"}
                if body["params"]["name"] == "inspect_platform_resource"
                else {**_change_response(operation="update"), "diff": diff, "confirmation_code": confirmation_code}
            )
            result = {"content": [{"type": "text", "text": json.dumps(payload)}]}
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": body["id"], "result": result})

    client_class = httpx.AsyncClient

    def client_factory(**kwargs: Any) -> httpx.AsyncClient:
        assert kwargs["follow_redirects"] is False
        assert kwargs["trust_env"] is False
        return client_class(transport=httpx.MockTransport(respond), **kwargs)

    monkeypatch.setattr(platform_mcp.httpx, "AsyncClient", client_factory)
    inspect, propose = platform_mcp.build_platform_prompt_tools("http://example.test/", "agent-example")
    assert "Sign in to use" in (await inspect.ainvoke({}))["error"]
    assert not calls

    token = platform_chat_token.set("interactive-token")
    bot_context = platform_bot_chat_ticket.set(bot_ticket)
    try:
        assert await inspect.ainvoke({}) == {
            "system_prompt": "Use the project runbook.", "revision": revision,
            "editable": False, "configuration_source": "deployment",
        }
        arguments = {
            "system_prompt": "Use the updated runbook.", "reason": "New runbook", "expected_revision": revision,
        }
        result = await propose.ainvoke({
            "type": "tool_call", "id": "example-call", "name": propose.name, "args": arguments,
        })
        expected = {**_CHANGE_CONTENT, "status": "awaiting_review"}
        assert json.loads(result.content) == expected
        assert platform_mcp.platform_proposal_stream_result(result, ("subagent",)) is None
        assert platform_mcp.platform_proposal_stream_result(result.model_copy(update={"name": "unrelated"}), ()) is None
        stream_result = platform_mcp.platform_proposal_stream_result(result, ())
        if bot_ticket:
            assert json.loads(stream_result) == {**expected, "confirmation_code": confirmation_code, "diff": diff}
            update = ((), "updates", {"tools": {"messages": [result]}})
            for encoder in (AGUIStreamEncoder(), CustomStreamEncoder()):
                frames = encoder.on_chunk(update)
                frame = next(frame for frame in frames if confirmation_code in frame)
                frame_data = json.loads(frame.split("data: ", 1)[1])
                assert json.loads(frame_data.get("content", frame_data.get("result")))["diff"] == diff
        else:
            assert stream_result is None
            assert result.artifact == {"platform_proposal": expected}
    finally:
        platform_bot_chat_ticket.reset(bot_context)
        platform_chat_token.reset(token)

    assert platform_mcp.platform_proposal_stream_result(result, ()) is None
    assert calls == [
        {"name": "inspect_platform_resource", "arguments": {"kind": "agent", "resource_id": "agent-example"}},
        {
            "name": "propose_platform_change",
            "arguments": {
                "kind": "agent",
                "operation": "update",
                "resource_id": "agent-example",
                "changes": {"system_prompt": "Use the updated runbook."},
                "reason": "New runbook",
                "expected_revision": revision,
            },
        },
    ]


def _mock_helper_tool_response(
    monkeypatch: pytest.MonkeyPatch,
    payload: dict[str, Any] | Callable[[dict[str, Any]], tuple[dict[str, Any], bool]],
    *,
    is_error: bool = False,
) -> list[dict[str, Any]]:
    calls: list[dict[str, Any]] = []

    def respond(request: httpx.Request) -> httpx.Response:
        assert request.url == "http://example.test/api/platform/helper/mcp"
        assert request.headers["authorization"] == "Bearer interactive-token"
        body = json.loads(request.content)
        if body["method"] == "notifications/initialized":
            return httpx.Response(202)
        if body["method"] == "initialize":
            result = {
                "protocolVersion": "2025-11-25",
                "serverInfo": {"name": "example", "version": "1"},
                "capabilities": {"tools": {}},
            }
        elif body["method"] == "tools/list":
            result = {"tools": []}
        else:
            assert body["method"] == "tools/call"
            params = body["params"]
            calls.append(params)
            data, failed = payload(params) if callable(payload) else (payload, is_error)
            result = {
                "content": [{"type": "text", "text": json.dumps(data)}],
                "isError": failed,
            }
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": body["id"], "result": result})

    client_class = httpx.AsyncClient

    def client_factory(**kwargs: Any) -> httpx.AsyncClient:
        return client_class(transport=httpx.MockTransport(respond), **kwargs)

    monkeypatch.setattr(platform_mcp.httpx, "AsyncClient", client_factory)
    return calls


@pytest.mark.parametrize(
    ("failure_status", "expected"),
    [(403, "This account does not have access to the platform tools."),
     (None, "The platform tools are temporarily unavailable.")],
)
async def test_platform_transport_reports_auth_and_connection_errors_without_the_upstream_body(
    monkeypatch: pytest.MonkeyPatch, failure_status: int | None, expected: str,
) -> None:
    async def respond(request: httpx.Request) -> httpx.Response:
        if failure_status is None:
            raise httpx.ConnectError("example upstream details", request=request)
        return httpx.Response(failure_status, text="example upstream details")

    client_class = httpx.AsyncClient
    monkeypatch.setattr(platform_mcp.httpx, "AsyncClient", lambda **kwargs:
                        client_class(transport=httpx.MockTransport(respond), **kwargs))
    token = platform_chat_token.set("interactive-token")
    try:
        result = await platform_mcp._call_platform_mcp("http://example.test", "list_platform_resources", {"kind": "agent"})
    finally:
        platform_chat_token.reset(token)
    assert result == {"error": expected}


async def test_helper_whoami_uses_caller_and_admitted_model(monkeypatch: pytest.MonkeyPatch) -> None:
    calls = _mock_helper_tool_response(monkeypatch, {
        "email": "user@example.com", "name": "Example user",
        "model": {"id": "untrusted-model", "provider": "untrusted-provider"},
        "access_token": "untrusted-token", "authorization": "untrusted-header", "role": "untrusted-role",
        "metadata": {"credential": "untrusted-secret"},
    })
    model = ModelConfig(id="example-model", provider="example-provider", streaming=True)
    [whoami] = [tool for tool in platform_mcp.build_platform_helper_tools("http://example.test", model) if tool.name == "whoami"]
    assert whoami.get_input_schema().model_json_schema()["properties"] == {}

    token = platform_chat_token.set("interactive-token")
    try:
        assert await whoami.ainvoke({}) == {
            "model": {"id": "example-model", "provider": "example-provider"},
            "account": {"email": "user@example.com", "name": "Example user"},
        }
    finally:
        platform_chat_token.reset(token)

    assert calls == [{"name": "whoami", "arguments": {}}]


@pytest.mark.parametrize(
    ("payload", "is_error"),
    [({"email": {}, "name": "Unverified name"}, False), ({"status": 403, "error": "untrusted account detail"}, True)],
)
async def test_helper_whoami_distinguishes_unverified_account_from_model(
    monkeypatch: pytest.MonkeyPatch, payload: dict[str, Any], is_error: bool,
) -> None:
    _mock_helper_tool_response(monkeypatch, payload, is_error=is_error)
    model = ModelConfig(id="example-model", provider="example-provider")
    [whoami] = [tool for tool in platform_mcp.build_platform_helper_tools("http://example.test", model) if tool.name == "whoami"]

    token = platform_chat_token.set("interactive-token")
    try:
        assert await whoami.ainvoke({}) == {
            "model": {"id": "example-model", "provider": "example-provider"},
            "account_error": "The signed-in CAIPE account could not be verified.",
        }
    finally:
        platform_chat_token.reset(token)


@pytest.mark.parametrize(("limit", "forwarded_limit"), [(100, 50), (0, 1), (10, 10)])
async def test_helper_normalizes_resource_list_limits_at_mcp_boundary(
    monkeypatch: pytest.MonkeyPatch, limit: int, forwarded_limit: int,
) -> None:
    payload: dict[str, Any] = {"kind": "agent", "resources": [{"name": "Example agent"}]}
    calls = _mock_helper_tool_response(monkeypatch, payload)
    model = ModelConfig(id="example-model", provider="example-provider")
    list_resources, *_ = platform_mcp.build_platform_helper_tools("http://example.test", model)
    assert "1 to 50" in list_resources.get_input_schema().model_json_schema()["properties"]["limit"]["description"]

    token = platform_chat_token.set("interactive-token")
    try:
        assert await list_resources.ainvoke({"kind": "agent", "limit": limit}) == payload
    finally:
        platform_chat_token.reset(token)

    assert len(calls) == 1
    assert calls[0]["name"] == "list_platform_resources"
    assert calls[0]["arguments"] == {"kind": "agent", "limit": forwarded_limit}


@pytest.mark.parametrize("kind", ["rag_collection", "rag_web_source"])
async def test_helper_discovers_and_inspects_knowledge_resources(
    monkeypatch: pytest.MonkeyPatch, kind: str,
) -> None:
    resource_id = "example-resource"
    listing = {"kind": kind, "resources": [{"resource_id": resource_id, "name": "Example"}]}
    inspection = {"kind": kind, "resource_id": resource_id, "resource": {"name": "Example"}}

    def respond(params: dict[str, Any]) -> tuple[dict[str, Any], bool]:
        return (listing if params["name"] == "list_platform_resources" else inspection), False

    calls = _mock_helper_tool_response(monkeypatch, respond)
    model = ModelConfig(id="example-model", provider="example-provider")
    list_resources, inspect, *_ = platform_mcp.build_platform_helper_tools("http://example.test", model)

    token = platform_chat_token.set("interactive-token")
    try:
        assert await list_resources.ainvoke({"kind": kind, "query": "Example"}) == listing
        assert await inspect.ainvoke({"kind": kind, "resource_id": resource_id}) == inspection
    finally:
        platform_chat_token.reset(token)

    assert calls == [
        {"name": "list_platform_resources", "arguments": {"kind": kind, "query": "Example", "limit": 10}},
        {"name": "inspect_platform_resource", "arguments": {"kind": kind, "resource_id": resource_id}},
    ]


@pytest.mark.parametrize(
    ("kind", "operation", "changes", "update_fields"),
    [
        ("rag_web_source", "create", {"name": "Example", "url": "https://example.com/docs", "crawl_mode": "recursive"}, {}),
        ("rag_collection", "create", {"name": "Example", "source_ids": ["source-example"]}, {}),
        ("rag_collection", "update", {"source_ids": ["source-primary", "source-example"]}, {
            "resource_id": "collection-example", "expected_revision": "a" * 64,
        }),
        ("agent", "update", {
            "rag_collection_ids": ["collection-primary", "collection-example"], "enable_knowledge_base_search": True,
        }, {
            "resource_id": "agent-example", "expected_revision": "b" * 64,
        }),
    ],
)
async def test_helper_proposes_a_reviewed_knowledge_change(
    monkeypatch: pytest.MonkeyPatch, kind: str, operation: str, changes: dict[str, Any], update_fields: dict[str, str],
) -> None:
    proposal = _change_response(kind, operation)
    calls = _mock_helper_tool_response(monkeypatch, proposal)
    model = ModelConfig(id="example-model", provider="example-provider")
    _, _, propose, *_ = platform_mcp.build_platform_helper_tools("http://example.test", model)
    arguments = {
        "kind": kind, "operation": operation, "changes": changes, "reason": "Requested change", **update_fields,
    }

    token = platform_chat_token.set("interactive-token")
    try:
        with platform_mcp.helper_proposal_scope():
            message = await propose.ainvoke({
                "type": "tool_call", "id": "example-call", "name": propose.name, "args": arguments,
            })
            assert json.loads(message.content) == _CHANGE_CONTENT
            assert json.loads(platform_mcp.platform_proposal_stream_result(message, ())) == proposal
    finally:
        platform_chat_token.reset(token)

    assert calls == [{"name": "propose_platform_change", "arguments": arguments}]


async def test_helper_checks_applied_web_proposal_and_current_ingestion_separately(monkeypatch: pytest.MonkeyPatch) -> None:
    resource_id = "src_web_example_0123456789ab"
    proposal = {
        "change_id": "chg_example", "status": "applied",
        "result": {"resource_id": resource_id, "ingestion_status": "ingesting"},
    }
    source = {
        "kind": "rag_web_source", "resource_id": resource_id,
        "resource": {"ingestion_status": "active", "ingestion_job_status": "completed_with_errors"},
    }

    def respond(params: dict[str, Any]) -> tuple[dict[str, Any], bool]:
        return (proposal if params["name"] == "get_platform_change" else source), False

    calls = _mock_helper_tool_response(monkeypatch, respond)
    model = ModelConfig(id="example-model", provider="example-provider")
    _, inspect, _, get_change, *_ = platform_mcp.build_platform_helper_tools("http://example.test", model)

    token = platform_chat_token.set("interactive-token")
    try:
        assert await get_change.ainvoke({"id": "chg_example"}) == proposal
        assert await inspect.ainvoke({"kind": "rag_web_source", "resource_id": resource_id}) == source
    finally:
        platform_chat_token.reset(token)

    assert calls == [
        {"name": "get_platform_change", "arguments": {"id": "chg_example"}},
        {"name": "inspect_platform_resource", "arguments": {"kind": "rag_web_source", "resource_id": resource_id}},
    ]


@pytest.mark.parametrize(
    ("server_payload", "message"),
    [
        ({"status": 400, "error": "example details"}, "The platform rejected the tool arguments. Check the arguments and retry."),
        ({"status": 400, "code": "INVALID_TOOL_ARGUMENTS", "argument": "limit", "error": "example details"},
         "Set limit to a whole number from 1 to 50."),
        ({"status": 400, "code": "INVALID_TOOL_ARGUMENTS", "argument": "query", "error": "example details"},
         "Set query to a string of at most 100 characters."),
        ({"status": 400, "code": "INVALID_TOOL_ARGUMENTS", "argument": "example details", "error": "example details"},
         "The platform rejected the tool arguments. Check the arguments and retry."),
        ({"error": "Invalid tool arguments."}, "The platform rejected the tool arguments. Check the arguments and retry."),
        ({"status": 401, "error": "example details"}, "Your sign-in was rejected for the platform tools. Sign in again."),
        ({"status": 403, "error": "example details"}, "This account does not have access to the requested resource or action."),
        ({"status": 403, "code": "DATASOURCE_PUBLISH_FORBIDDEN", "error": "example details"},
         "You need Search access to the datasources you add to this knowledge base."),
        ({"status": 404, "code": "KNOWLEDGE_BASES_DISABLED", "error": "example details"},
         "Knowledge Bases is unavailable in this deployment."),
        ({"status": 400, "code": "PLATFORM_AGENT_KNOWLEDGE_SEARCH_REQUIRED", "error": "example details"},
         "Set enable_knowledge_base_search to true alongside rag_collection_ids to include the agent's search tool in the review."),
        ({"status": 409, "error": "example details"}, "The saved prompt has changed. Inspect it before proposing another edit."),
        ({"status": 429, "error": "example details"}, "The platform tools are receiving too many requests. Try again shortly."),
        ({"status": 503, "error": "example details"}, "The platform tools are temporarily unavailable."),
        ({"error": "example details"}, "The platform tools are temporarily unavailable."),
    ],
)
async def test_helper_classifies_tool_errors_without_forwarding_server_text(
    monkeypatch: pytest.MonkeyPatch, server_payload: dict[str, Any], message: str,
) -> None:
    _mock_helper_tool_response(monkeypatch, server_payload, is_error=True)
    token = platform_chat_token.set("interactive-token")
    try:
        assert await platform_mcp._call_platform_mcp("http://example.test", "list_platform_resources", {"kind": "agent"}) == {
            "error": message,
        }
    finally:
        platform_chat_token.reset(token)


async def test_helper_describes_knowledge_conflicts_without_prompt_error(monkeypatch: pytest.MonkeyPatch) -> None:
    _mock_helper_tool_response(monkeypatch, {"status": 409, "error": "Example details"}, is_error=True)
    model = ModelConfig(id="example-model", provider="example-provider")
    _, _, propose, *_ = platform_mcp.build_platform_helper_tools("http://example.test", model)
    token = platform_chat_token.set("interactive-token")
    try:
        with platform_mcp.helper_proposal_scope():
            result = await propose.ainvoke({
                "kind": "rag_collection", "operation": "create", "changes": {"name": "Example"}, "reason": "Requested",
            })
    finally:
        platform_chat_token.reset(token)

    assert result == {"error": "The requested Knowledge Base or web source change conflicts with saved state. Check existing resources."}


async def test_helper_proposes_only_one_change_per_turn(monkeypatch: pytest.MonkeyPatch) -> None:
    calls = _mock_helper_tool_response(monkeypatch, _change_response())
    model = ModelConfig(id="example-model", provider="openai")
    _, _, propose, *_ = platform_mcp.build_platform_helper_tools("http://example.test", model)
    arguments = {"kind": "agent", "operation": "create", "changes": {"name": "Example"}, "reason": "Requested draft"}

    token = platform_chat_token.set("interactive-token")
    try:
        with platform_mcp.helper_proposal_scope():
            results = await gather(*(propose.ainvoke(arguments) for _ in range(3)))
        assert results.count(_CHANGE_CONTENT) == 1
        assert all("one change per turn" in result["error"] for result in results if result != _CHANGE_CONTENT)
        with platform_mcp.helper_proposal_scope():
            assert await propose.ainvoke(arguments) == _CHANGE_CONTENT
    finally:
        platform_chat_token.reset(token)
    assert len(calls) == 2


def _clone_arguments() -> dict[str, Any]:
    return {
        "kind": "agent", "operation": "create", "clone_from_agent_id": "agent-example",
        "changes": {"name": "Example copy", "owner_team_slug": "example-team"}, "reason": "Requested draft",
    }


async def test_helper_corrects_rejected_owner_field_and_saves_one_proposal(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def respond(params: dict[str, Any]) -> tuple[dict[str, Any], bool]:
        if "owner_team_id" in params["arguments"]["changes"]:
            return {"code": "PLATFORM_AGENT_TEAM_FIELD", "status": 400, "error": "Internal details"}, True
        return _change_response(), False

    calls = _mock_helper_tool_response(monkeypatch, respond)
    model = ModelConfig(id="example-model", provider="example-provider")
    _, _, propose, *_ = platform_mcp.build_platform_helper_tools("http://example.test", model)
    schema = propose.get_input_schema().model_json_schema()
    assert "owner_team_slug" in schema["properties"]["changes"]["description"]
    args = _clone_arguments()
    invalid = {**args, "changes": {"name": "Example copy", "owner_team_id": "example-id"}}
    token = platform_chat_token.set("interactive-token")
    try:
        with platform_mcp.helper_proposal_scope():
            rejection = await propose.ainvoke(invalid)
            assert rejection["retryable"] is True
            assert "changes.owner_team_slug" in rejection["error"]
            assert "resource_id" in rejection["error"]
            assert "Internal details" not in rejection["error"]
            assert await propose.ainvoke(args) == _CHANGE_CONTENT
            assert "one change per turn" in (await propose.ainvoke(args))["error"]
    finally:
        platform_chat_token.reset(token)
    assert [call["arguments"] for call in calls] == [invalid, args]


async def test_helper_retries_invalid_clone_model_without_dropping_the_selection(monkeypatch: pytest.MonkeyPatch) -> None:
    def respond(params: dict[str, Any]) -> tuple[dict[str, Any], bool]:
        if isinstance(params["arguments"]["changes"]["model"], str):
            return {"code": "PLATFORM_AGENT_MODEL_FIELDS", "status": 400}, True
        return _change_response(), False

    calls = _mock_helper_tool_response(monkeypatch, respond)
    model = ModelConfig(id="example-default", provider="example-provider")
    _, _, propose, *_ = platform_mcp.build_platform_helper_tools("http://example.test", model)
    args = _clone_arguments()
    invalid = {**args, "changes": {**args["changes"], "model": "Example Alternate"}}
    corrected = {**args, "changes": {**args["changes"], "model": {"id": "alternate", "provider": "example-provider"}}}
    token = platform_chat_token.set("interactive-token")
    try:
        with platform_mcp.helper_proposal_scope():
            rejected = await propose.ainvoke(invalid)
            assert rejected["retryable"] is True
            assert "changes.model" in rejected["error"]
            assert "provider" in rejected["error"]
            assert await propose.ainvoke(corrected) == _CHANGE_CONTENT
    finally:
        platform_chat_token.reset(token)
    assert [call["arguments"] for call in calls] == [invalid, corrected]


def test_helper_tool_failure_reaches_the_chat_stream() -> None:
    content = json.dumps({"error": "The platform rejected the tool arguments."})
    result = ToolMessage(name="propose_platform_change", tool_call_id="example-call", content=content)
    frames = AGUIStreamEncoder().on_chunk(((), "updates", {"tools": {"messages": [result]}}))
    assert any("event: TOOL_CALL_RESULT" in frame for frame in frames)
    assert any("The platform rejected the tool arguments." in frame for frame in frames)


async def test_helper_caps_consecutive_validation_rejections(monkeypatch: pytest.MonkeyPatch) -> None:
    calls = _mock_helper_tool_response(
        monkeypatch, {"code": "INVALID_TOOL_ARGUMENTS", "status": 400, "argument": "changes"}, is_error=True,
    )
    model = ModelConfig(id="example-model", provider="example-provider")
    _, _, propose, *_ = platform_mcp.build_platform_helper_tools("http://example.test", model)
    token = platform_chat_token.set("interactive-token")
    try:
        with platform_mcp.helper_proposal_scope():
            args = _clone_arguments()
            assert (await propose.ainvoke(args))["retryable"] is True
            assert (await propose.ainvoke(args))["retryable"] is True
            assert "correction limit" in (await propose.ainvoke(args))["error"]
            assert "one change per turn" in (await propose.ainvoke(args))["error"]
    finally:
        platform_chat_token.reset(token)
    assert len(calls) == 3


@pytest.mark.parametrize("failure_status", [None, 400, 403, 503])
async def test_helper_locks_after_ambiguous_or_nonvalidation_failure(
    monkeypatch: pytest.MonkeyPatch, failure_status: int | None,
) -> None:
    def respond(_params: dict[str, Any]) -> tuple[dict[str, Any], bool]:
        if failure_status is None:
            raise httpx.ReadTimeout("Timed out after sending the proposal")
        return {"status": failure_status, "error": "Internal details"}, True

    calls = _mock_helper_tool_response(monkeypatch, respond)
    model = ModelConfig(id="example-model", provider="example-provider")
    _, _, propose, *_ = platform_mcp.build_platform_helper_tools("http://example.test", model)
    token = platform_chat_token.set("interactive-token")
    try:
        with platform_mcp.helper_proposal_scope():
            args = _clone_arguments()
            rejection = await propose.ainvoke(args)
            assert "retryable" not in rejection
            assert "Internal details" not in rejection["error"]
            assert "one change per turn" in (await propose.ainvoke(args))["error"]
    finally:
        platform_chat_token.reset(token)
    assert len(calls) == 1


async def test_helper_serializes_proposal_dispatch_until_validation_rejects(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    started = Event()
    finish = Event()
    async def respond(_base_url: str, _name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        if "owner_team_id" in arguments["changes"]:
            started.set()
            await finish.wait()
            return {"error": "Use the team slug.", "_validation_rejection": True}
        return _change_response()

    call = AsyncMock(side_effect=respond)
    monkeypatch.setattr(platform_mcp, "_call_platform_mcp", call)
    model = ModelConfig(id="example-model", provider="example-provider")
    _, _, propose, *_ = platform_mcp.build_platform_helper_tools("http://example.test", model)
    args = _clone_arguments()
    invalid = {**args, "changes": {"name": "Example copy", "owner_team_id": "example-id"}}
    with platform_mcp.helper_proposal_scope():
        first = create_task(propose.ainvoke(invalid))
        await started.wait()
        try:
            assert "one change per turn" in (await propose.ainvoke(args))["error"]
        finally:
            finish.set()
        assert (await first)["retryable"] is True
        results = await gather(propose.ainvoke(args), propose.ainvoke(args))
        assert results.count(_CHANGE_CONTENT) == 1
        assert all("one change per turn" in result["error"] for result in results if result != _CHANGE_CONTENT)
    assert call.await_count == 2
