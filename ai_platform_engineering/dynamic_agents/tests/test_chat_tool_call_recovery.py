"""Keep model-output exhaustion actionable at every chat boundary."""

import importlib
import json
from collections.abc import AsyncGenerator
from typing import Any
from unittest.mock import AsyncMock, MagicMock, Mock

import pytest

from dynamic_agents.models import ChatRequest, DynamicAgentConfig, ModelConfig, UserContext
from dynamic_agents.services.platform_review import PlatformReviewResumeError
from dynamic_agents.services.stream_encoders import get_encoder
from dynamic_agents.services.tool_call_recovery import ToolCallRecoveryError

chat = importlib.import_module("dynamic_agents.routes.chat")
ERROR = "The model reached its output token limit. Stopped after one unsuccessful repair attempt."


def _cache(error: Exception) -> MagicMock:
    fail = Mock(side_effect=error)

    async def failed_stream(*args: Any, **kwargs: Any) -> AsyncGenerator[str, None]:
        yield fail()

    runtime = MagicMock(stream=failed_stream, resume=failed_stream)
    return MagicMock(get_or_create=AsyncMock(return_value=runtime))


@pytest.mark.parametrize("protocol", ["custom", "agui"])
@pytest.mark.parametrize("resume", [False, True])
async def test_stream_error_returns_safe_recovery_guidance(monkeypatch: pytest.MonkeyPatch, protocol: str, resume: bool) -> None:
    cache = _cache(ToolCallRecoveryError(ERROR))
    monkeypatch.setattr(chat, "get_runtime_cache", lambda: cache)
    agent = DynamicAgentConfig(
        _id="example-agent",
        name="Example Agent",
        system_prompt="Help",
        owner_id="user@example.com",
        model=ModelConfig(id="test", provider="test"),
    )
    kwargs = dict(
        agent_config=agent,
        mcp_servers=[],
        session_id="example",
        user=UserContext(email="user@example.com"),
        encoder=get_encoder(protocol),
    )
    frames = (
        chat._generate_resume_sse_events(**kwargs, resume_data="continue")
        if resume
        else chat._generate_sse_events(**kwargs, message="start")
    )
    wire = "".join([frame async for frame in frames])
    assert chat.TOOL_CALL_RECOVERY_ERROR in wire
    assert ERROR not in wire


@pytest.mark.parametrize(
    ("exception", "status_code", "error", "code"),
    [
        (ToolCallRecoveryError(ERROR), 422, chat.TOOL_CALL_RECOVERY_ERROR, None),
        (
            PlatformReviewResumeError("Private checkpoint details"),
            409,
            "Finish the pending platform review before sending a new message.",
            "platform_review_required",
        ),
    ],
)
async def test_invoke_returns_safe_recovery_guidance(
    monkeypatch: pytest.MonkeyPatch, exception: Exception, status_code: int, error: str, code: str | None,
) -> None:
    cache = _cache(exception)
    monkeypatch.setattr(chat, "get_runtime_cache", lambda: cache)
    monkeypatch.setattr(chat, "_enforce_chat_authz", AsyncMock())
    monkeypatch.setattr(chat, "get_settings", lambda: MagicMock(invoke_persist_history=True))
    agent = DynamicAgentConfig(
        _id="example-agent",
        name="Example Agent",
        system_prompt="Help",
        owner_id="user@example.com",
        model=ModelConfig(id="test", provider="test"),
    )
    mongo = MagicMock(get_agent=MagicMock(return_value=agent), get_agent_mcp_servers=MagicMock(return_value=[]))
    response = await chat.chat_invoke(
        ChatRequest(message="start", agent_id=agent.id, conversation_id="example"),
        user=UserContext(email="user@example.com"),
        mongo=mongo,
    )
    assert response.status_code == status_code
    body = json.loads(response.body)
    assert body["success"] is False
    assert body["error"] == error
    assert body.get("code") == code
    assert str(exception) not in response.body.decode()


@pytest.mark.parametrize("protocol", ["custom", "agui"])
@pytest.mark.parametrize("resume", [False, True])
async def test_native_thread_conflicts_have_a_specific_stream_error(monkeypatch: pytest.MonkeyPatch, protocol: str, resume: bool) -> None:
    cache = MagicMock(get_or_create=AsyncMock(side_effect=chat.NativeThreadBusyError("busy")))
    monkeypatch.setattr(chat, "get_runtime_cache", lambda: cache)
    agent = DynamicAgentConfig(_id="example", name="Example", system_prompt="Help", owner_id="user@example.test", model=ModelConfig(id="example", provider="example"))
    kwargs = dict(agent_config=agent, mcp_servers=[], session_id="example", user=UserContext(email="user@example.test"), encoder=get_encoder(protocol))
    events = chat._generate_resume_sse_events(**kwargs, resume_data="continue") if resume else chat._generate_sse_events(**kwargs, message="example")
    wire = "".join([frame async for frame in events])
    assert "conversation_busy" in wire and chat.GENERIC_AGENT_ERROR not in wire
