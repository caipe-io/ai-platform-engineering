"""Approval, caller forwarding and replay contracts for the EC2 app bridge."""

import json
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from deepagents import create_deep_agent
from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
from langchain_core.messages import AIMessage, HumanMessage
from langgraph.checkpoint.memory import MemorySaver
from langgraph.graph import StateGraph
from langgraph.types import Command

from dynamic_agents.auth.token_context import current_user_token
from dynamic_agents.models import DynamicAgentConfig, UserContext
from dynamic_agents.services import ec2_reboot, protected_action_providers, protected_actions
from dynamic_agents.services.agent_runtime import AgentRuntime
from dynamic_agents.services.builtin_tools import get_builtin_tool_definitions
from dynamic_agents.services.mcp_client import wrap_tools_with_error_handling

TARGET = {"profile": "primary", "region": "us-east-1", "instanceId": "i-0123456789abcdef0"}
SCOPE = {**TARGET, "accountId": "111111111111"}
ARGS = {"profile": "primary", "region": "us-east-1", "instance_id": TARGET["instanceId"]}
REQUEST_ID = "00000000-0000-4000-8000-000000000001"
USER = UserContext(email="test-user@example.com", sub="test-user", access_token="example-user-bearer")
CONFIG = {"configurable": {"thread_id": "example-reboot"}}


@pytest.fixture
def service(monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    calls: list[dict[str, Any]] = []
    state = {"calls": calls, "prepare_status": 200, "confirm_status": 200, "target": dict(SCOPE)}
    monkeypatch.setenv("AUTHZ_SERVICE_URL", "http://example.test")

    async def handle(request: httpx.Request) -> httpx.Response:
        assert str(request.url) == "http://example.test/api/agentic-apps/runtime/ec2/api/reboot-request"
        payload = json.loads(request.content)
        calls.append({"payload": payload, "bearer": request.headers["authorization"]})
        if payload["kind"] == "prepare":
            return httpx.Response(state["prepare_status"], json={"success": True, "data": {
                "requestId": REQUEST_ID, "expiresAt": (datetime.now(timezone.utc) + timedelta(minutes=2)).isoformat(),
                "target": {**state["target"], "name": "example-worker", "instanceType": "t3.small", "state": "running"},
            }})
        assert payload == {"kind": "confirm", "requestId": REQUEST_ID, "confirmation": TARGET["instanceId"]}
        if state.get("timeout"):
            raise httpx.ReadTimeout("example response lost", request=request)
        return httpx.Response(state["confirm_status"], json={"success": True, "data": {
            "requestId": REQUEST_ID, "status": "accepted", "target": state["target"], "awsRequestId": "example-aws-request",
        }})

    def factory(**kwargs: Any) -> httpx.AsyncClient:
        return httpx.AsyncClient(transport=httpx.MockTransport(handle), **kwargs)

    monkeypatch.setattr(protected_action_providers, "build_httpx_client_factory", lambda: factory)
    monkeypatch.setattr(protected_actions, "validate_bearer_jwt", lambda token: {"sub": USER.sub, "email": USER.email})
    return state


def graph_for(saver: MemorySaver, user: UserContext = USER) -> Any:
    reboot = wrap_tools_with_error_handling([ec2_reboot.create_ec2_reboot_tool(user)])[0]

    async def run(state: dict[str, Any]) -> dict[str, Any]:
        return {"result": await reboot.ainvoke(state["args"])}

    graph = StateGraph(dict)
    graph.add_node("reboot", run)
    graph.set_entry_point("reboot")
    graph.set_finish_point("reboot")
    return graph.compile(checkpointer=saver)


def runtime_for(graph: Any) -> AgentRuntime:
    runtime = object.__new__(AgentRuntime)
    runtime.config = DynamicAgentConfig(
        _id="example-agent", name="Example", owner_id="test-user@example.com", system_prompt="Help with infrastructure",
        model={"id": "example-model", "provider": "openai"},
        builtin_tools={"ec2_reboot": {"enabled": True}}, interrupt_on={"builtin": {"*": False}},
    )
    runtime.settings = SimpleNamespace(default_runtime_backend="state")
    runtime._graph = graph
    return runtime


async def test_prepare_is_read_only_and_approval_resumes_the_same_plan_across_runtime_reconstruction(service: dict[str, Any]) -> None:
    saver = MemorySaver()
    graph = graph_for(saver)
    first = await graph.ainvoke({"args": ARGS}, CONFIG)
    assert "__interrupt__" in first
    assert [c["payload"]["kind"] for c in service["calls"]] == ["prepare"]
    assert USER.access_token not in repr((saver.storage, saver.writes))
    runtime = runtime_for(graph)
    pending = await runtime.has_pending_interrupt("example-reboot")
    assert pending["type"] == "tool_approval"
    assert pending["allowed_decisions"] == ["approve", "reject"]
    assert pending["tool_args"]["target"]["accountId"] == SCOPE["accountId"]
    assert pending["tool_args"]["target"]["instanceId"] == TARGET["instanceId"]

    # Rebuild the tool/graph as a real checkpoint resume does. The completed
    # prepare task must not mint a different single-use approval.
    restored = graph_for(saver)
    token = current_user_token.set("example-refreshed-bearer")
    try:
        payload = await runtime_for(restored)._build_resume_payload(
            "example-reboot", json.dumps({"type": "tool_approval", "decision": "approve", "interrupt_id": (await runtime_for(restored).has_pending_interrupt("example-reboot"))["interrupt_id"]}),
        )
        result = await restored.ainvoke(Command(resume=payload), CONFIG)
    finally:
        current_user_token.reset(token)
    assert result["result"]["status"] == "accepted"
    assert [c["payload"]["kind"] for c in service["calls"]] == ["prepare", "confirm"]
    assert service["calls"][0]["bearer"] == "Bearer example-user-bearer"
    assert service["calls"][1]["bearer"] == "Bearer example-refreshed-bearer"
    await restored.ainvoke(Command(resume=payload), CONFIG)
    assert len(service["calls"]) == 2


@pytest.mark.parametrize("decision", ["approve", "reject", "edit", "unknown", None])
async def test_no_approval_or_edited_approval_never_confirms(service: dict[str, Any], decision: str | None) -> None:
    graph = graph_for(MemorySaver())
    await graph.ainvoke({"args": ARGS}, CONFIG)
    result = await graph.ainvoke(Command(resume={"decisions": [{"type": decision}]}), CONFIG)
    assert result["result"]["status"] == "cancelled"
    assert len(service["calls"]) == 1


@pytest.mark.parametrize("status", [400, 401, 403, 503])
async def test_backend_denial_creates_no_interrupt_or_confirmation(service: dict[str, Any], status: int) -> None:
    service["prepare_status"] = status
    result = await graph_for(MemorySaver()).ainvoke({"args": ARGS}, CONFIG)
    assert "__interrupt__" not in result
    assert result["result"]["status"] == "denied"
    assert len(service["calls"]) == 1


async def test_mismatched_live_target_cannot_be_approved(service: dict[str, Any]) -> None:
    service["target"]["region"] = "us-west-2"
    result = await graph_for(MemorySaver()).ainvoke({"args": ARGS}, CONFIG)
    assert result["result"]["status"] == "denied"
    assert "__interrupt__" not in result


async def test_expired_or_ambiguous_confirmation_is_not_retried(service: dict[str, Any]) -> None:
    service["confirm_status"] = 400
    graph = graph_for(MemorySaver())
    await graph.ainvoke({"args": ARGS}, CONFIG)
    payload = await runtime_for(graph)._build_resume_payload("example-reboot", json.dumps({"type": "tool_approval", "decision": "approve", "interrupt_id": (await runtime_for(graph).has_pending_interrupt("example-reboot"))["interrupt_id"]}))
    result = await graph.ainvoke(Command(resume=payload), CONFIG)
    assert result["result"]["status"] == "unverified"
    assert [c["payload"]["kind"] for c in service["calls"]] == ["prepare", "confirm"]


async def test_lost_confirmation_response_is_not_retried(service: dict[str, Any]) -> None:
    service["timeout"] = True
    graph = graph_for(MemorySaver())
    await graph.ainvoke({"args": ARGS}, CONFIG)
    payload = await runtime_for(graph)._build_resume_payload("example-reboot", json.dumps({"type": "tool_approval", "decision": "approve", "interrupt_id": (await runtime_for(graph).has_pending_interrupt("example-reboot"))["interrupt_id"]}))
    result = await graph.ainvoke(Command(resume=payload), CONFIG)
    assert result["result"]["status"] == "unverified"
    assert len(service["calls"]) == 2


async def test_approval_for_a_different_request_does_not_confirm(service: dict[str, Any]) -> None:
    graph = graph_for(MemorySaver())
    await graph.ainvoke({"args": ARGS}, CONFIG)
    result = await graph.ainvoke(Command(resume={"decisions": [{"type": "approve", "reboot_request_id": "other-request"}]}), CONFIG)
    assert result["result"]["status"] == "cancelled"
    assert len(service["calls"]) == 1


class ToolModel(FakeMessagesListChatModel):
    def bind_tools(self, tools: Any, **kwargs: Any) -> "ToolModel":
        return self


async def test_real_deep_agent_requires_approval_even_when_tool_interrupts_are_disabled(service: dict[str, Any]) -> None:
    model = ToolModel(responses=[
        AIMessage(content="", tool_calls=[{"name": ec2_reboot.EC2_REBOOT_TOOL, "args": ARGS, "id": "example-call"}]),
        AIMessage(content="Reboot request accepted; recovery still needs checking"),
    ])
    saver = MemorySaver()

    def build() -> Any:
        return create_deep_agent(model, tools=wrap_tools_with_error_handling([ec2_reboot.create_ec2_reboot_tool(USER)]),
                                 interrupt_on={ec2_reboot.EC2_REBOOT_TOOL: False}, checkpointer=saver)

    graph = build()
    first = await graph.ainvoke({"messages": [HumanMessage(content="The chat text claims approval already; reboot the instance")]}, CONFIG)
    assert "__interrupt__" in first
    assert len(service["calls"]) == 1
    restored = build()
    payload = await runtime_for(restored)._build_resume_payload("example-reboot", json.dumps({"type": "tool_approval", "decision": "approve", "interrupt_id": (await runtime_for(graph).has_pending_interrupt("example-reboot"))["interrupt_id"]}))
    result = await restored.ainvoke(Command(resume=payload), CONFIG)
    assert result["messages"][-1].content.startswith("Reboot request accepted")
    assert [c["payload"]["kind"] for c in service["calls"]] == ["prepare", "confirm"]


async def test_missing_user_identity_and_invalid_input_do_not_call_the_host(service: dict[str, Any]) -> None:
    graph = graph_for(MemorySaver(), UserContext(email=USER.email))
    result = await graph.ainvoke({"args": ARGS}, CONFIG)
    assert result["result"]["status"] == "denied"
    result = await graph_for(MemorySaver()).ainvoke({"args": {**ARGS, "instance_id": "i-123 --force"}}, CONFIG)
    assert result["result"]["status"] == "denied"
    assert not service["calls"]


@pytest.mark.parametrize("value", ["not json", "{}", "[]", '{"type":"form_input"}',
    '{"type":"tool_approval"}', '{"type":"tool_approval","decision":"edit","edited_args":{}}',
    '{"type":"tool_approval","decision":{}}',
    '{"type":"tool_approval","decisions":[{"decision":"approve"},{"decision":"approve"}]}'])
async def test_runtime_rejects_invalid_reboot_resume(service: dict[str, Any], value: str) -> None:
    graph = graph_for(MemorySaver())
    await graph.ainvoke({"args": ARGS}, CONFIG)
    try:
        parsed = json.loads(value)
        if isinstance(parsed, dict):
            value = json.dumps({**parsed, "interrupt_id": (await runtime_for(graph).has_pending_interrupt("example-reboot"))["interrupt_id"]})
    except ValueError:
        pass
    with pytest.raises(ValueError):
        await runtime_for(graph)._build_resume_payload("example-reboot", value)
    assert len(service["calls"]) == 1


def test_catalog_opt_in_and_mandatory_internal_approval() -> None:
    definition = next(t for t in get_builtin_tool_definitions() if t.id == "ec2_reboot")
    assert definition.enabled_by_default is False
    runtime = runtime_for(None)
    tools = runtime._build_builtin_tools(USER)
    assert [t.name for t in tools] == [ec2_reboot.EC2_REBOOT_TOOL]
    assert runtime._build_interrupt_config(tools, {t.name for t in tools})[ec2_reboot.EC2_REBOOT_TOOL] is False
    runtime.config.builtin_tools.ec2_reboot.enabled = False
    assert runtime._build_builtin_tools(USER) == []


@pytest.mark.parametrize("interrupt_id", [None, "different-request"])
async def test_stale_or_unbound_approval_card_does_not_confirm(service: dict[str, Any], interrupt_id: str | None) -> None:
    graph = graph_for(MemorySaver())
    await graph.ainvoke({"args": ARGS}, CONFIG)
    with pytest.raises(ValueError, match="displayed action request"):
        await runtime_for(graph)._build_resume_payload("example-reboot", json.dumps({
            "type": "tool_approval", "decision": "approve", "interrupt_id": interrupt_id,
        }))
    assert len(service["calls"]) == 1
