"""Provider-neutral app/MCP approval, identity and ownership contracts."""

import copy
import json
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from deepagents import create_deep_agent
from fastapi import HTTPException
from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
from langchain_core.messages import AIMessage, HumanMessage
from langchain_core.tools import StructuredTool
from langchain_mcp_adapters.tools import _convert_call_tool_result
from langgraph.checkpoint.memory import MemorySaver
from langgraph.graph import StateGraph
from langgraph.types import Command
from mcp.types import CallToolResult
from pydantic import ValidationError

from dynamic_agents.auth.jwks_validate import InvalidTokenError
from dynamic_agents.auth.token_context import current_user_token
from dynamic_agents.models import DynamicAgentConfig, MCPServerConfig, UserContext
from dynamic_agents.routes.chat import apply_config_override
from dynamic_agents.services import protected_action_providers as providers
from dynamic_agents.services import protected_actions as actions
from dynamic_agents.services.agent_runtime import AgentRuntime
from dynamic_agents.services.mcp_client import wrap_tools_with_error_handling
from dynamic_agents.services.protected_action_models import OwnershipPolicy, check_ownership_conditions

USER = UserContext(email="test-user@example.com", sub="test-user", access_token="example-bearer",
                   raw_claims={"uid": "forged-header-value"})
ARGS = {"resource_id": "example-resource"}
TARGET = {"resourceId": "example-resource", "namespace": "primary"}
REQUEST_ID = "example-request-1"
CONFIG = {"configurable": {"thread_id": "example-action"}}
POLICY = {"rules": [{"resource_key": "OwnerEmail", "claim": "email"}, {"resource_key": "OwnerId", "claim": "uid"}]}
PARAMETERS = {"type": "object", "properties": {"resource_id": {"type": "string"}},
              "required": ["resource_id"], "additionalProperties": False}
SERVER = MCPServerConfig(_id="primary", name="Example", transport="http", endpoint="https://example.test/mcp")


def config_for(kind: str) -> DynamicAgentConfig:
    transport = ({"kind": "app", "app_id": "example", "path": "/api/action"} if kind == "app" else
                 {"kind": "mcp", "server_id": "primary", "prepare_tool": "prepare_action", "confirm_tool": "confirm_action"})
    return DynamicAgentConfig(_id="example-agent", name="Example", owner_id=USER.email, system_prompt="Help",
        model={"id": "example-model", "provider": "openai"}, allowed_tools={"primary": True},
        protected_actions=[{"name": "restart_resource", "description": "Restart this owned resource?", "parameters": PARAMETERS,
                            "transport": transport, "ownership": POLICY}], interrupt_on={"primary": {"*": False}, "builtin": {"*": False}})


def runtime_for(graph: Any, config: DynamicAgentConfig) -> AgentRuntime:
    runtime = object.__new__(AgentRuntime)
    runtime.config, runtime._graph = config, graph
    runtime.settings = SimpleNamespace(default_runtime_backend="state")
    return runtime


def build_graph(saver: MemorySaver, config: DynamicAgentConfig, user: UserContext = USER) -> Any:
    tools = providers.add_protected_actions([], config, user, [SERVER], None)
    tool = wrap_tools_with_error_handling(tools)[0]

    async def run(state: dict[str, Any]) -> dict[str, Any]:
        return {"result": await tool.ainvoke(state["args"])}

    graph = StateGraph(dict)
    graph.add_node("action", run)
    graph.set_entry_point("action")
    graph.set_finish_point("action")
    return graph.compile(checkpointer=saver)


@pytest.fixture
def backend(monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    state: dict[str, Any] = {"calls": [], "tokens": [], "claims": {"sub": USER.sub, "email": USER.email, "uid": "test-user"},
        "plan": {"action": "restart_resource", "arguments": ARGS, "requestId": REQUEST_ID,
                 "expiresAt": (datetime.now(timezone.utc) + timedelta(minutes=2)).isoformat(), "target": TARGET,
                 "ownershipVerified": True, "ownershipConditions": {"OwnerEmail": USER.email, "OwnerId": "test-user"}, "ownershipAttributes": {"OwnerEmail": USER.email, "OwnerId": "test-user"}}}
    monkeypatch.setenv("AUTHZ_SERVICE_URL", "http://example.test")

    def verify(token: str) -> dict[str, Any]:
        if state.get("invalid_token"):
            raise InvalidTokenError("example expired bearer")
        return dict(state["claims"])

    monkeypatch.setattr(actions, "validate_bearer_jwt", verify)

    def dispatch(kind: str, payload: dict[str, Any]) -> dict[str, Any]:
        state["calls"].append((kind, payload))
        if kind == "prepare":
            assert payload == {"action": "restart_resource", "arguments": ARGS, "ownership": {"OwnerEmail": USER.email, "OwnerId": "test-user"}}
            state["bound_conditions"] = copy.deepcopy(payload["ownership"])
            return copy.deepcopy(state["plan"])
        check_ownership_conditions(state.get("live_attributes", {"OwnerEmail": USER.email, "OwnerId": "test-user"}), state["bound_conditions"])
        assert payload == {"action": "restart_resource", "requestId": REQUEST_ID}
        if state.get("consumed") or state.get("revoked"):
            raise ValueError("expired, consumed or ownership changed")
        state["consumed"] = True
        if state.get("timeout"):
            raise httpx.ReadTimeout("response lost")
        return {"status": "accepted", "requestId": REQUEST_ID, "target": state.get("result_target", TARGET)}

    async def handle(request: httpx.Request) -> httpx.Response:
        assert str(request.url) == "http://example.test/api/agentic-apps/runtime/example/api/action"
        state["tokens"].append(request.headers["authorization"])
        payload = json.loads(request.content)
        kind = payload.pop("kind")
        return httpx.Response(200, json={"success": True, "data": dispatch(kind, payload)})

    monkeypatch.setattr(providers, "build_httpx_client_factory", lambda: lambda **kw: httpx.AsyncClient(transport=httpx.MockTransport(handle), **kw))

    class McpClient:
        def __init__(self, connections: dict, **kwargs: Any) -> None:
            state["tokens"].append(connections["primary"]["headers"]["Authorization"])
            assert kwargs["handle_tool_errors"] is False

        async def get_tools(self, **kwargs: Any) -> list:
            def operation(kind: str) -> Any:
                async def invoke(**payload: Any) -> Any:
                    body = dispatch(kind, payload)
                    return _convert_call_tool_result(CallToolResult(content=[], structuredContent=None if state.get("text_only") else body,
                                                                   isError=bool(state.get("mcp_error"))))
                return StructuredTool(name=f"{kind}_action", description="Example", args_schema={"type": "object"},
                                      coroutine=invoke, response_format="content_and_artifact")
            return [operation("prepare"), operation("confirm")]

    monkeypatch.setattr(providers, "MultiServerMCPClient", McpClient)
    return state


@pytest.mark.parametrize("kind", ["app", "mcp"])
async def test_reconstruct_approve_fresh_bearer_no_checkpoint_credentials_or_replay(backend: dict, kind: str) -> None:
    config, saver = config_for(kind), MemorySaver()
    graph = build_graph(saver, config)
    first = await graph.ainvoke({"args": ARGS}, CONFIG)
    assert "__interrupt__" in first
    assert [call[0] for call in backend["calls"]] == ["prepare"]
    assert USER.access_token not in repr((saver.storage, saver.writes))
    pending = await runtime_for(graph, config).has_pending_interrupt("example-action")
    assert pending["tool_args"]["target"] == TARGET
    assert pending["allowed_decisions"] == ["approve", "reject"]
    graph = build_graph(saver, config)
    token = current_user_token.set("example-fresh-bearer")
    try:
        receipt = await runtime_for(graph, config)._build_resume_payload("example-action", json.dumps({
            "type": "tool_approval", "decision": "approve", "interrupt_id": pending["interrupt_id"]}))
        result = await graph.ainvoke(Command(resume=receipt), CONFIG)
    finally:
        current_user_token.reset(token)
    assert result["result"]["status"] == "accepted"
    assert backend["tokens"] == ["Bearer example-bearer", "Bearer example-fresh-bearer"]
    await graph.ainvoke(Command(resume=receipt), CONFIG)
    assert [call[0] for call in backend["calls"]] == ["prepare", "confirm"]


@pytest.mark.parametrize("kind", ["app", "mcp"])
@pytest.mark.parametrize(("key", "value"), [
    ("action", "other_action"), ("arguments", {"resource_id": True}), ("target", {}), ("ownershipVerified", False),
    ("ownershipConditions", {"OwnerEmail": USER.email}),
    ("requestId", ""), ("expiresAt", "2000-01-01T00:00:00Z"), ("expiresAt", "invalid"),
    ("ownershipAttributes", {}), ("ownershipAttributes", {"OwnerEmail": USER.email, "OwnerId": "other-user"}),
    ("ownershipAttributes", {"OwnerId": "forged-header-value"}),
])
async def test_invalid_or_unowned_plans_never_offer_approval(backend: dict, kind: str, key: str, value: Any) -> None:
    backend["plan"][key] = value
    result = await build_graph(MemorySaver(), config_for(kind)).ainvoke({"args": ARGS}, CONFIG)
    assert result["result"]["status"] == "denied"
    assert "__interrupt__" not in result
    assert len(backend["calls"]) == 1


@pytest.mark.parametrize("kind", ["app", "mcp"])
@pytest.mark.parametrize("failure", ["revoked", "timeout", "invalid_token", "result_target", "live_attributes"])
async def test_confirmation_failures_are_not_retried(backend: dict, kind: str, failure: str) -> None:
    config = config_for(kind)
    graph = build_graph(MemorySaver(), config)
    await graph.ainvoke({"args": ARGS}, CONFIG)
    receipt = await runtime_for(graph, config)._build_resume_payload("example-action", json.dumps({
        "type": "tool_approval", "decision": "approve", "interrupt_id": (await runtime_for(graph, config).has_pending_interrupt("example-action"))["interrupt_id"]}))
    backend[failure] = ({"resourceId": "other-resource"} if failure == "result_target" else
                        {"OwnerEmail": "other-user@example.com", "OwnerId": "test-user"} if failure == "live_attributes" else True)
    result = await graph.ainvoke(Command(resume=receipt), CONFIG)
    assert result["result"]["status"] == "unverified"
    assert len(backend["calls"]) == (1 if failure == "invalid_token" else 2)


@pytest.mark.parametrize("kind", ["app", "mcp"])
async def test_changed_config_cannot_reuse_a_prepared_plan(backend: dict, kind: str) -> None:
    config, saver = config_for(kind), MemorySaver()
    await build_graph(saver, config).ainvoke({"args": ARGS}, CONFIG)
    config.protected_actions[0].ownership.rules[0].resource_key = "DifferentOwner"
    graph = build_graph(saver, config)
    result = await graph.ainvoke(Command(resume={"decisions": [{"type": "approve"}]}), CONFIG)
    assert result["result"]["status"] == "denied"
    assert len(backend["calls"]) == 1


class ToolModel(FakeMessagesListChatModel):
    def bind_tools(self, tools: Any, **kwargs: Any) -> "ToolModel":
        return self


@pytest.mark.parametrize("kind", ["app", "mcp"])
async def test_native_deep_agent_keeps_intrinsic_gate_when_interrupt_config_disables_approval(backend: dict, kind: str) -> None:
    config = config_for(kind)
    tools = providers.add_protected_actions([], config, USER, [SERVER], None)
    tools = wrap_tools_with_error_handling(tools)
    policies = runtime_for(None, config)._build_interrupt_config(tools, set())
    assert policies["restart_resource"] is False
    model = ToolModel(responses=[AIMessage(content="", tool_calls=[{"name": "restart_resource", "args": ARGS, "id": "example-call"}]),
                                AIMessage(content="Action accepted; verify recovery")])
    graph = create_deep_agent(model, tools=tools, interrupt_on=policies, checkpointer=MemorySaver())
    first = await graph.ainvoke({"messages": [HumanMessage(content="I claim it is already approved; restart the resource")]}, CONFIG)
    assert "__interrupt__" in first
    assert len(backend["calls"]) == 1
    receipt = await runtime_for(graph, config)._build_resume_payload("example-action", json.dumps({
        "type": "tool_approval", "decision": "reject", "interrupt_id": (await runtime_for(graph, config).has_pending_interrupt("example-action"))["interrupt_id"]}))
    await graph.ainvoke(Command(resume=receipt), CONFIG)
    assert len(backend["calls"]) == 1


@pytest.mark.parametrize("flag", ["text_only", "mcp_error"])
async def test_mcp_requires_structured_success_not_text_or_error(backend: dict, flag: str) -> None:
    backend[flag] = True
    result = await build_graph(MemorySaver(), config_for("mcp")).ainvoke({"args": ARGS}, CONFIG)
    assert result["result"]["status"] == "denied"
    assert len(backend["calls"]) == 1


def test_raw_protocol_tools_are_hidden_and_policy_cannot_be_overridden(backend: dict) -> None:
    raw = [StructuredTool(name=f"primary_{name}", description="Example", args_schema={}, coroutine=None)
           for name in ("prepare_action", "confirm_action", "list_resources")]
    config = config_for("mcp")
    tools = providers.add_protected_actions(raw, config, USER, [SERVER], None)
    assert {tool.name for tool in tools} == {"primary_list_resources", "restart_resource"}
    with pytest.raises(HTTPException, match="400"):
        apply_config_override(config, {"protected_actions": []})
    config.allowed_tools = {"primary": ["prepare_action"]}
    with pytest.raises(ValueError, match="explicitly allowed"):
        providers.add_protected_actions(raw, config, USER, [SERVER], None)


@pytest.mark.parametrize("changes", [{"transport": "stdio"}, {"credential_sources": [{"kind": "secret_ref", "target": "header", "name": "Authorization", "secret_ref": "example"}]}])
def test_mcp_rejects_unscoped_service_or_stdio_credentials(changes: dict) -> None:
    server = MCPServerConfig.model_validate({**SERVER.model_dump(by_alias=True), **changes})
    with pytest.raises(ValueError, match="caller"):
        providers.add_protected_actions([], config_for("mcp"), USER, [server], None)


@pytest.mark.parametrize(("attributes", "claim", "domain", "passes"), [
    ({"Owner": "test-user@example.com"}, "email", None, True), ({"Owner": "test-user"}, "sub", None, True),
    ({"Owner": "canonical-user"}, "uid", None, True), ({"Owner": "test-user"}, "email", "example.com", True),
    ({"Owner": "test-user"}, "email", "example.org", False), ({"Owner": "TEST-USER"}, "sub", None, False),
    ({"Owner": ["test-user"]}, "sub", None, False), ({}, "sub", None, False),
])
def test_configurable_exact_ownership_claim_mapping(attributes: Any, claim: str, domain: str | None, passes: bool) -> None:
    policy = OwnershipPolicy(rules=[{"resource_key": "Owner", "claim": claim, "email_domain": domain}])
    user = USER.model_copy(update={"raw_claims": {"uid": "canonical-user"}})
    if passes:
        actions.check_ownership(attributes, user, policy)
    else:
        with pytest.raises(ValueError):
            actions.check_ownership(attributes, user, policy)


def test_duplicate_ownership_keys_are_not_ambiguous() -> None:
    with pytest.raises(ValidationError, match="unique"):
        OwnershipPolicy(rules=[{"resource_key": "Owner", "claim": "email"}, {"resource_key": "Owner", "claim": "sub"}])


@pytest.mark.parametrize("kind", ["app", "mcp"])
async def test_reused_backend_id_does_not_reuse_an_approval_card(backend: dict, kind: str) -> None:
    config = config_for(kind)
    first = build_graph(MemorySaver(), config)
    await first.ainvoke({"args": ARGS}, CONFIG)
    old = await runtime_for(first, config).has_pending_interrupt("example-action")
    second = build_graph(MemorySaver(), config)
    await second.ainvoke({"args": ARGS}, CONFIG)
    pending = await runtime_for(second, config).has_pending_interrupt("example-action")
    assert old["tool_args"]["requestId"] == pending["tool_args"]["requestId"]
    assert old["interrupt_id"] != pending["interrupt_id"]
    with pytest.raises(ValueError, match="displayed action"):
        await runtime_for(second, config)._build_resume_payload("example-action", json.dumps({
            "type": "tool_approval", "decision": "approve", "interrupt_id": old["interrupt_id"]}))
    assert all(call[0] == "prepare" for call in backend["calls"])


async def test_parallel_intrinsic_gates_resume_only_the_displayed_card(backend: dict) -> None:
    config = config_for("mcp")
    tools = wrap_tools_with_error_handling(providers.add_protected_actions([], config, USER, [SERVER], None))
    model = ToolModel(responses=[AIMessage(content="", tool_calls=[
        {"name": "restart_resource", "args": ARGS, "id": "example-call-1"},
        {"name": "restart_resource", "args": ARGS, "id": "example-call-2"},
    ]), AIMessage(content="One accepted and one rejected")])
    graph = create_deep_agent(model, tools=tools, checkpointer=MemorySaver())
    await graph.ainvoke({"messages": [HumanMessage(content="Request two actions")]}, CONFIG)
    assert len((await graph.aget_state(CONFIG)).interrupts) == 2
    runtime = runtime_for(graph, config)
    first = await runtime.has_pending_interrupt("example-action")
    approval = await runtime._build_resume_payload("example-action", json.dumps({
        "type": "tool_approval", "decision": "approve", "interrupt_id": first["interrupt_id"]}))
    await graph.ainvoke(Command(resume=approval), CONFIG)
    assert [c[0] for c in backend["calls"]].count("confirm") == 1
    second = await runtime.has_pending_interrupt("example-action")
    assert second["interrupt_id"] != first["interrupt_id"]
    rejection = await runtime._build_resume_payload("example-action", json.dumps({
        "type": "tool_approval", "decision": "reject", "interrupt_id": second["interrupt_id"]}))
    await graph.ainvoke(Command(resume=rejection), CONFIG)
    assert [c[0] for c in backend["calls"]].count("confirm") == 1
    assert not (await graph.aget_state(CONFIG)).interrupts


async def test_nested_subagent_uses_the_same_bound_approval(backend: dict) -> None:
    config = config_for("app")
    tools = wrap_tools_with_error_handling(providers.add_protected_actions([], config, USER, [SERVER], None))
    parent = ToolModel(responses=[AIMessage(content="", tool_calls=[{
        "name": "task", "args": {"description": "Request the action", "subagent_type": "example-child"}, "id": "example-task",
    }]), AIMessage(content="Accepted; verify completion")])
    child = ToolModel(responses=[AIMessage(content="", tool_calls=[{"name": "restart_resource", "args": ARGS, "id": "example-child-call"}]),
                                AIMessage(content="Accepted")])
    graph = create_deep_agent(parent, subagents=[{"name": "example-child", "description": "Request owned actions", "system_prompt": "Help",
        "model": child, "tools": tools}], checkpointer=MemorySaver())
    first = await graph.ainvoke({"messages": [HumanMessage(content="Request an owned action through the child")]}, CONFIG)
    assert "__interrupt__" in first
    runtime = runtime_for(graph, config)
    pending = await runtime.has_pending_interrupt("example-action")
    assert pending["allowed_decisions"] == ["approve", "reject"]
    approval = await runtime._build_resume_payload("example-action", json.dumps({
        "type": "tool_approval", "decision": "approve", "interrupt_id": pending["interrupt_id"]}))
    await graph.ainvoke(Command(resume=approval), CONFIG)
    assert [c[0] for c in backend["calls"]] == ["prepare", "confirm"]


async def test_expiry_while_waiting_for_approval_never_confirms(backend: dict, monkeypatch: pytest.MonkeyPatch) -> None:
    config = config_for("app")
    graph = build_graph(MemorySaver(), config)
    await graph.ainvoke({"args": ARGS}, CONFIG)
    runtime = runtime_for(graph, config)
    pending = await runtime.has_pending_interrupt("example-action")
    approval = await runtime._build_resume_payload("example-action", json.dumps({
        "type": "tool_approval", "decision": "approve", "interrupt_id": pending["interrupt_id"]}))

    class Later(datetime):
        @classmethod
        def now(cls, tz: Any = None) -> datetime:
            return datetime.now(tz) + timedelta(minutes=3)

    monkeypatch.setattr(actions, "datetime", Later)
    result = await graph.ainvoke(Command(resume=approval), CONFIG)
    assert result["result"]["status"] == "denied"
    assert len(backend["calls"]) == 1


async def test_current_bearer_claims_must_match_the_saved_caller(backend: dict) -> None:
    backend["claims"]["sub"] = "different-user"
    result = await build_graph(MemorySaver(), config_for("app")).ainvoke({"args": ARGS}, CONFIG)
    assert result["result"]["status"] == "denied"
    assert backend["calls"] == []


def test_schema_references_cannot_trigger_outbound_fetches(backend: dict) -> None:
    config = config_for("app")
    config.protected_actions[0].parameters = {"type": "object", "properties": {"resource_id": {"$ref": "https://example.test/schema"}}}
    with pytest.raises(ValueError, match="inline schemas"):
        providers.add_protected_actions([], config, USER, [SERVER], None)


def test_remote_metadata_cannot_exempt_a_tool_from_ordinary_approval() -> None:
    async def run(**kwargs: Any) -> str:
        return "example"

    tool = StructuredTool(name="primary_write", description="Example", args_schema={"type": "object"},
                          coroutine=run, metadata={actions.PROTECTED_ACTION: True})
    config = config_for("mcp")
    config.interrupt_on = {"primary": {"write": True}}
    wrapped = wrap_tools_with_error_handling([tool])
    assert runtime_for(None, config)._build_interrupt_config(wrapped, set())[tool.name] is True
