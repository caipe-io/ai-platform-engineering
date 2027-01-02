from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
from deepagents import create_deep_agent
from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
from langchain_core.messages import AIMessage, AIMessageChunk, HumanMessage, ToolMessage
from langchain_core.tools import tool
from langgraph.checkpoint.memory import MemorySaver
from langgraph.store.memory import InMemoryStore

from dynamic_agents.auth.token_context import platform_bot_chat_ticket, platform_chat_token
from dynamic_agents.models import DynamicAgentConfig, ModelConfig
from dynamic_agents.services import agent_runtime, platform_mcp
from dynamic_agents.services.agent_runtime import AgentRuntime
from dynamic_agents.services.execution import RuntimeEvent, TurnOutcome, execute_turn
from dynamic_agents.services.platform_review import PlatformChangeReviewMiddleware, PlatformReviewResumeError
from dynamic_agents.services.skills import build_skills_files
from dynamic_agents.services.stream_encoders.agui_sse import AGUIStreamEncoder
from dynamic_agents.services.stream_encoders.custom_sse import CustomStreamEncoder


class ToolModel(FakeMessagesListChatModel):
    def bind_tools(self, tools: Any, **kwargs: Any) -> ToolModel:
        return self


def runtime_for(graph: Any) -> AgentRuntime:
    runtime = object.__new__(AgentRuntime)
    runtime.config = DynamicAgentConfig(
        _id="agent-example",
        name="Example",
        owner_id="user@example.com",
        system_prompt="Help",
        model={"id": "test-model", "provider": "openai"},
    )
    runtime._resolved_model_id = runtime.config.model.id
    runtime._graph = graph
    runtime._initialized = True
    runtime._active_stream_count = 0
    runtime._user = None
    runtime._client_context = None
    runtime._mcp_credential_warnings = []
    runtime._failed_servers_permanent = []
    runtime._failed_servers_transient = []
    runtime._mcp_credential_failed_server_ids = []
    runtime._failed_skills = []
    runtime._failed_workflows = []
    runtime.settings = SimpleNamespace(
        max_input_file_bytes=5_242_880, max_input_turn_bytes=20_971_520, max_input_files=20,
        caipe_api_url="https://example.test",
    )
    runtime._get_attachment_store = lambda: None
    runtime._build_stream_config = lambda session_id, *_: {"configurable": {"thread_id": session_id}}
    runtime._record_turn = MagicMock()
    return runtime


def test_payload_projection_preserves_custom_wire_without_sse_parsing() -> None:
    chunk = ((), "messages", (AIMessageChunk(content="Example response"), {"langgraph_node": "model"}))
    wire = CustomStreamEncoder()
    typed = CustomStreamEncoder(lambda name, data: RuntimeEvent("custom", name, data))
    frames = wire.on_chunk(chunk)
    payloads = typed.on_chunk(chunk)
    assert frames
    assert frames == [f"event: {item.name}\ndata: {json.dumps(item.data)}\n\n" for item in payloads]


@pytest.mark.asyncio
async def test_real_deep_agent_pauses_then_resumes_from_native_checkpoint() -> None:
    @tool
    def request_user_input(prompt: str, fields: list[dict[str, Any]]) -> str:
        """Ask for input before continuing."""
        return str(fields)

    saver = MemorySaver()
    model = ToolModel(
        responses=[
            AIMessage(
                content="",
                tool_calls=[
                    {
                        "name": "request_user_input",
                        "args": {
                            "prompt": "Choose",
                            "fields": [{"field_name": "value", "field_type": "text"}],
                        },
                        "id": "call-example",
                    }
                ],
            ),
            AIMessage(content="Selected value received"),
        ]
    )
    graph = create_deep_agent(
        model, tools=[request_user_input], interrupt_on={"request_user_input": True}, checkpointer=saver
    )
    first = [
        event
        async for event in execute_turn(
            runtime_for(graph), session_id="native-thread", user_id="user@example.com", message="Ask me"
        )
    ]
    assert isinstance(first[-1], TurnOutcome)
    assert first[-1].status == "paused"
    assert first[-1].interrupt["interrupt_id"]
    # Reconstruct the graph and runtime while retaining the native checkpoint.
    graph = create_deep_agent(
        model, tools=[request_user_input], interrupt_on={"request_user_input": True}, checkpointer=saver
    )
    resumed = [
        event
        async for event in execute_turn(
            runtime_for(graph),
            session_id="native-thread",
            user_id="user@example.com",
            resume_data=json.dumps({"type": "form_input", "values": {"value": "example"}}),
        )
    ]
    assert resumed[-1].status == "completed"
    assert "Selected value received" in resumed[-1].result["content"]
    assert not (await graph.aget_state({"configurable": {"thread_id": "native-thread"}})).interrupts


async def test_shared_review_does_not_pause_another_participant(monkeypatch: pytest.MonkeyPatch) -> None:
    change_id = "chg_20000000-0000-0000-0000-000000000000"
    monkeypatch.setattr(platform_mcp, "_call_platform_mcp", AsyncMock(return_value={
        "change_id": change_id, "status": "pending", "confirmation_code": "012345abcdef",
        "diff": "+Example", "shared": True, "slack_buttons": True,
    }))
    tools = platform_mcp.build_bot_platform_tools("https://example.test", "example-agent")
    args = {"kind": "agent", "operation": "update", "changes": {"append_prompt_instruction": "Example"}, "reason": "Example"}
    model = ToolModel(responses=[
        AIMessage(content="", tool_calls=[{"name": "propose_bot_platform_change", "args": args, "id": "proposal-call"}]),
        AIMessage(content="Another answer"),
    ])
    saver = MemorySaver()
    graph = create_deep_agent(model, tools=tools, middleware=[PlatformChangeReviewMiddleware()], checkpointer=saver)
    thread = "shared-thread"
    bearer = platform_chat_token.set("example-owner")
    ticket = platform_bot_chat_ticket.set("a" * 64)
    try:
        with platform_mcp.helper_proposal_scope():
            started = "".join([
                frame async for frame in runtime_for(graph).stream("Propose", thread, "owner@example.test", None, AGUIStreamEncoder())
            ])
        assert "slack_buttons" in started and change_id in started
        assert "Another answer" not in started
        assert not (await graph.aget_state({"configurable": {"thread_id": thread}})).interrupts
    finally:
        platform_bot_chat_ticket.reset(ticket)
        platform_chat_token.reset(bearer)

    participant = runtime_for(create_deep_agent(model, tools=[], middleware=[PlatformChangeReviewMiddleware()], checkpointer=saver))
    response = "".join([
        frame async for frame in participant.stream("Question", thread, "second@example.test", None, AGUIStreamEncoder())
    ])
    assert "Another answer" in response


@pytest.mark.parametrize(("tool_name", "pending_status", "decision", "bot"), [
    ("propose_platform_change", "pending", "applied", False),
    ("propose_agent_prompt_edit", "awaiting_review", "expired", False),
    ("propose_agent_prompt_edit", "awaiting_review", "cancelled", False),
    ("propose_agent_prompt_edit", "awaiting_review", "applied", True),
    ("propose_agent_prompt_edit", "awaiting_review", "cancelled", True),
])
async def test_platform_review_preserves_and_resumes_the_original_turn(
    monkeypatch: pytest.MonkeyPatch, tool_name: str, pending_status: str, decision: str, bot: bool,
) -> None:
    change_id = "chg_20000000-0000-0000-0000-000000000000"
    prepare = AsyncMock(return_value={
        "change_id": change_id,
        "status": "pending",
        "confirmation_code": "012345abcdef",
        "diff": "-Before\n+After",
        "review": {"kind": "agent", "operation": "create", "reason": "Example request",
                   "diff": {"name": {"before": None, "after": "Example"}}, "expires_at": "2026-12-12T00:00:00Z"},
    })
    monkeypatch.setattr(platform_mcp, "_call_platform_mcp", prepare)
    base_url = "https://example.test"
    if tool_name == "propose_platform_change":
        _, _, propose, *_ = platform_mcp.build_platform_helper_tools(base_url, ModelConfig(id="example-model", provider="openai"))
        args = {"kind": "agent", "operation": "create", "changes": {"name": "Example"}, "reason": "Example request"}
    else:
        _, propose = platform_mcp.build_platform_prompt_tools(base_url, "example-agent")
        args = {"system_prompt": "Example instructions", "reason": "Example request", "expected_revision": "a" * 64}

    model = ToolModel(responses=[
        AIMessage(content="", tool_calls=[{"name": tool_name, "args": args, "id": "proposal-tool-call"}]),
        AIMessage(content="The original turn continued."),
    ])
    saver = MemorySaver()
    graph = create_deep_agent(model, tools=[propose], middleware=[PlatformChangeReviewMiddleware()], checkpointer=saver)
    thread = "example-platform-thread"
    config = {"configurable": {"thread_id": thread}}
    outcome: dict[str, Any] = {"change_id": change_id, "status": "pending"}

    async def read_outcome(_base_url: str, _change_id: str) -> dict[str, Any]:
        assert platform_chat_token.get() == "example-refreshed"
        assert platform_bot_chat_ticket.get() == ("b" * 64 if bot else None)
        return outcome

    status = AsyncMock(side_effect=read_outcome)
    monkeypatch.setattr(agent_runtime, "read_platform_proposal", status)
    bearer = platform_chat_token.set("example-initial")
    ticket = platform_bot_chat_ticket.set("a" * 64 if bot else None)
    try:
        native = runtime_for(graph)
        with platform_mcp.helper_proposal_scope():
            started = "".join([
                frame async for frame in native.stream("Prepare an example", thread, "user@example.test", None, AGUIStreamEncoder())
            ])
        assert "platform_change_review" in started
        assert change_id in started
        assert "The original turn continued." not in started
        first_state = await graph.aget_state(config)
        old_tool = next(message for message in first_state.values["messages"] if isinstance(message, ToolMessage))
        assert first_state.interrupts
        assert json.loads(old_tool.content) == {"change_id": change_id, "status": pending_status}
    finally:
        platform_bot_chat_ticket.reset(ticket)
        platform_chat_token.reset(bearer)

    graph = create_deep_agent(model, tools=[propose], middleware=[PlatformChangeReviewMiddleware()], checkpointer=saver)
    runtime = runtime_for(graph)
    data = json.dumps({"type": "platform_change", "change_id": change_id})
    with pytest.raises(PlatformReviewResumeError):
        await runtime._build_resume_payload(thread, data)
    status.assert_not_awaited()
    with pytest.raises(PlatformReviewResumeError):
        _ = [
            frame async for frame in runtime.stream("Start over", thread, "user@example.test", None, AGUIStreamEncoder())
        ]

    bearer = platform_chat_token.set("example-refreshed")
    ticket = platform_bot_chat_ticket.set("b" * 64 if bot else None)
    try:
        for invalid in ("not JSON", '{"type":"tool_approval","decision":"approve"}',
                        data.replace(change_id, "chg_30000000-0000-0000-0000-000000000000")):
            with pytest.raises(PlatformReviewResumeError):
                await runtime._build_resume_payload(thread, invalid)
        status.assert_not_awaited()
        with pytest.raises(PlatformReviewResumeError, match="no verified decision"):
            await runtime._build_resume_payload(thread, data)
        assert (await graph.aget_state(config)).interrupts
        status.assert_awaited_once_with("https://example.test", change_id)
        outcome["status"] = decision
        if decision == "applied":
            outcome["result"] = {"resource_id": "example-agent"}
        resumed = "".join([
            frame async for frame in runtime.resume(thread, "user@example.test", data, None, AGUIStreamEncoder())
        ])
        assert "The original turn continued." in resumed
        assert "proposal-tool-call" not in resumed
        with pytest.raises(PlatformReviewResumeError, match="no matching"):
            await runtime._build_resume_payload(thread, data)
    finally:
        platform_bot_chat_ticket.reset(ticket)
        platform_chat_token.reset(bearer)

    completed = await graph.aget_state(config)
    assert not completed.interrupts
    messages = completed.values["messages"]
    [new_tool] = [message for message in messages if isinstance(message, ToolMessage)]
    assert new_tool.id == old_tool.id
    result = json.loads(new_tool.content)
    summary = result.pop("message")
    assert result == outcome
    if decision == "applied":
        assert "change has been saved" in summary
        assert "review is complete" in summary
    else:
        assert "change was not saved" in summary
    assert [message.content for message in messages if isinstance(message, HumanMessage)] == ["Prepare an example"]
    prepare.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("resume_data", [None, '{"type":"form_input","values":{}}'])
async def test_cancellation_before_stream_initialization_never_starts_graph(resume_data: str | None) -> None:
    graph = MagicMock()
    runtime = runtime_for(graph)
    cancellation = asyncio.Event()
    cancellation.set()
    events = [event async for event in execute_turn(runtime, session_id="example", user_id="user@example.test", message="example", resume_data=resume_data, cancellation_event=cancellation)]
    assert events == [TurnOutcome("cancelled")]
    graph.astream.assert_not_called()


def test_skill_snapshots_do_not_replace_shared_files_or_another_runtime_skills() -> None:
    runtime = runtime_for(MagicMock())
    runtime._session_id = "example-session"
    runtime._store = InMemoryStore()
    files, _ = build_skills_files([{"name": "example", "content": "---\nname: example\ndescription: Example\n---\nOriginal instructions"}])
    original = runtime._build_skill_store_backend(files)
    assert "Original instructions" in original.read("/default/example/SKILL.md").file_data["content"]
    other = runtime_for(MagicMock())
    other._session_id = "other-session"
    other._store = runtime._store
    assert other._build_skill_store_backend({}).read("/default/example/SKILL.md").error
    revised, _ = build_skills_files([{"name": "example", "content": "---\nname: example\ndescription: Example\n---\nUpdated instructions"}])
    latest = runtime._build_skill_store_backend(revised)
    assert "Updated instructions" in latest.read("/default/example/SKILL.md").file_data["content"]
    assert "Original instructions" in original.read("/default/example/SKILL.md").file_data["content"]


@pytest.mark.asyncio
async def test_runtime_skill_routes_reject_sync_and_async_mutation() -> None:
    runtime = runtime_for(MagicMock())
    runtime._session_id = "example"
    runtime._store = InMemoryStore()
    files, _ = build_skills_files([{"name": "example", "content": "Original instructions"}])
    backend = runtime._build_skill_store_backend(files)
    path = "/default/example/SKILL.md"
    written = backend.write("/new.md", "replace")
    async_written = await backend.awrite("/new.md", "replace")
    edited = backend.edit(path, "Original", "Changed")
    async_edited = await backend.aedit(path, "Original", "Changed")
    uploaded = backend.upload_files([(path, b"replace")])
    async_uploaded = await backend.aupload_files([(path, b"replace")])
    assert written.error
    assert async_written.error
    assert edited.error
    assert async_edited.error
    assert uploaded[0].error
    assert async_uploaded[0].error
    assert "Original instructions" in backend.read(path).file_data["content"]
