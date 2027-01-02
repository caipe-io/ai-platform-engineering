"""The browser helper owns its runtime and checkpoint namespace."""

import asyncio
import json
from collections.abc import AsyncIterator
from datetime import datetime, timezone
from hashlib import sha256
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from dynamic_agents.models import PLATFORM_HELPER_CHECKPOINTS, AgentBackendConfig, ModelConfig, UserContext
from dynamic_agents.routes import chat as chat_routes
from dynamic_agents.services import platform_mcp
from dynamic_agents.services.platform_helper import (
    PLATFORM_HELPER_TICKETS,
    PlatformHelperAdmission,
    PlatformHelperTurn,
    admit_platform_helper_turn,
    helper_navigation_scope,
    show_me,
)

TICKET = "e" * 64
BEARER = "example-bearer"
USER = UserContext(email="example@example.test", sub="example")
MODEL = ModelConfig(id="example-model", provider="example-provider")
REVISION = "f" * 64
NAVIGATION_TARGET = {"id": "example-list", "label": "Example list", "href": "/example/list"}
TURN_DATA = {
    "model": MODEL.model_dump(),
    "app_name": "Example Workspace",
    "message": "Update the named example.",
    "conversation_id": "defe29ad-c6f3-485b-bd38-ef5f7b49f933",
    "turn_id": "turn-12345678-example",
    "current_page": "Agents",
    "focused_resource": {"kind": "agent", "resource_id": "example-agent"},
    "navigation_targets": [NAVIGATION_TARGET],
}


def test_show_me_accepts_only_registered_controls() -> None:
    turn = PlatformHelperTurn.model_validate(TURN_DATA)
    with helper_navigation_scope(turn.navigation_targets):
        assert show_me.invoke({}) == {"targets": [NAVIGATION_TARGET]}
        assert show_me.invoke({"target_id": "example-list"}) == {"target_id": "example-list", "href": "/example/list"}
        assert "error" in show_me.invoke({"target_id": "https://example.test"})
    assert show_me.invoke({}) == {"targets": []}


def test_admission_consumes_ticket_with_exact_verified_identity_and_expiry() -> None:
    db = MagicMock()
    consume = db[PLATFORM_HELPER_TICKETS].find_one_and_update
    consume.side_effect = [TURN_DATA, None]
    admission = PlatformHelperAdmission(ticket=TICKET)
    turn = asyncio.run(admit_platform_helper_turn(db, admission, USER, BEARER))

    query = consume.call_args.args[0]
    assert query["_id"] == sha256(TICKET.encode()).hexdigest()
    assert query["bearer_hash"] == sha256(BEARER.encode()).hexdigest()
    assert query["subject"] == "example"
    assert query["expires_at"]["$gt"] <= datetime.now(timezone.utc)
    assert query["admitted_at"] == {"$exists": False}
    update = consume.call_args.args[1]
    assert update["$set"]["expires_at"] > update["$set"]["admitted_at"]
    assert {"message", "model", "focused_resource", "navigation_targets"} <= update["$unset"].keys()
    assert turn.turn_id == TURN_DATA["turn_id"]
    assert turn.user_message().startswith("Current app page: Agents\nCurrent page focus")
    assert turn.user_message().endswith(TURN_DATA["message"])
    assert "example-agent" in turn.user_message()
    assert turn.session_id("example") == turn.session_id("example")
    assert turn.session_id("example") != turn.session_id("another-user")

    config = turn.agent_config()
    assert config.is_system and config.model == MODEL
    assert config.name == "Example Workspace Helper"
    assert config.system_prompt.startswith("You are the Example Workspace Helper.")
    assert "Call whoami for questions about the signed-in account" in config.system_prompt
    assert "search the product documentation" in config.system_prompt
    assert "50 results per list call" in config.system_prompt
    assert not config.allowed_tools and not config.allowed_remote_agents
    assert not config.interrupt_on
    assert config.backend.config.checkpoint_collection == PLATFORM_HELPER_CHECKPOINTS

    with pytest.raises(HTTPException) as rejected:
        asyncio.run(admit_platform_helper_turn(db, admission, USER, BEARER))
    assert rejected.value.status_code == 403


@pytest.mark.parametrize("page", ["Knowledge Bases / Search", None])
def test_helper_context_names_general_or_unknown_pages_without_resource_focus(page: str | None) -> None:
    turn = PlatformHelperTurn.model_validate({
        **TURN_DATA, "current_page": page, "focused_resource": None, "message": "What page am I on?",
        "path": "/example-page?token=example-secret",
    })
    assert turn.user_message() == f"Current app page: {page or 'Unknown'}\n\nUser message:\nWhat page am I on?"


def test_helper_context_includes_only_allowlisted_advisory_chat_issues() -> None:
    context = {
        **TURN_DATA, "current_page": "Chat conversation", "focused_resource": None,
        "chat_issues": [{"code": "mcp_server_unavailable", "server_name": "example-service"}],
    }
    turn = PlatformHelperTurn.model_validate(context)
    assert 'Visible chat issues (advisory): [{"code": "mcp_server_unavailable", "server_name": "example-service"}]' in turn.user_message()
    other_page = PlatformHelperTurn.model_validate({**context, "current_page": "Settings"})
    assert "Visible chat issues" not in other_page.user_message()
    with pytest.raises(ValidationError):
        PlatformHelperTurn.model_validate({**context, "chat_issues": [{"code": "chat_warning", "text": "Example private text"}]})


def test_helper_admission_requires_verified_browser_identity_and_only_accepts_ticket() -> None:
    db = MagicMock()
    with pytest.raises(HTTPException, match="A verified web session is required."):
        asyncio.run(admit_platform_helper_turn(db, PlatformHelperAdmission(ticket=TICKET), USER, None))
    db.__getitem__.assert_not_called()
    with pytest.raises(ValidationError):
        PlatformHelperAdmission.model_validate({"ticket": TICKET, "config_override": {"allowed_tools": {"example": True}}})


@pytest.mark.parametrize("collection", [PLATFORM_HELPER_CHECKPOINTS, f"{PLATFORM_HELPER_CHECKPOINTS}_writes"])
def test_standard_agent_configs_cannot_mount_helper_checkpoints(collection: str) -> None:
    with pytest.raises(ValidationError):
        AgentBackendConfig(checkpoint_collection=collection)


def test_helper_only_calls_proposal_mcp_with_revision_and_defaults_new_agent_model(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    call = AsyncMock(return_value={
        "change_id": "chg_2be62123-35bb-487c-be45-d8b8b8d799da",
        "status": "pending",
        "review": {
            "kind": "agent",
            "operation": "update",
            "reason": "Improve answers.",
            "diff": {"system_prompt": {"before": "Example prompt.", "after": "Be helpful."}},
            "expires_at": "2026-12-12T00:00:00Z",
        },
    })
    monkeypatch.setattr(platform_mcp, "_call_platform_mcp", call)
    _, _, propose, *_ = platform_mcp.build_platform_helper_tools("http://example.test", MODEL)
    update = {
        "kind": "agent",
        "operation": "update",
        "resource_id": "example-agent",
        "changes": {"system_prompt": "Be helpful."},
        "reason": "Improve answers.",
    }
    with platform_mcp.helper_proposal_scope():
        assert "error" in asyncio.run(propose.ainvoke(update))
        call.assert_not_called()
        result = asyncio.run(propose.ainvoke({**update, "expected_revision": REVISION}))
    assert result == {
        "change_id": "chg_2be62123-35bb-487c-be45-d8b8b8d799da", "status": "pending",
    }
    call.assert_awaited_once_with("http://example.test", "propose_platform_change", {**update, "expected_revision": REVISION})

    create = {"kind": "agent", "operation": "create", "changes": {"name": "Example"}, "reason": "Try a new prompt."}
    call.return_value = {**call.return_value, "review": {**call.return_value["review"], "operation": "create"}}
    with platform_mcp.helper_proposal_scope():
        asyncio.run(propose.ainvoke(create))
    call.assert_awaited_with(
        "http://example.test", "propose_platform_change",
        {**create, "changes": {"name": "Example", "model": {"id": MODEL.id, "provider": MODEL.provider}}},
    )


HELPER_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX2YAAAAASUVORK5CYII="
HELPER_IMAGE = {"mime_type": "image/png", "name": "example.png", "data": HELPER_PNG}


def test_private_ticket_redeems_an_image_and_removes_the_bytes() -> None:
    db = MagicMock()
    consume = db[PLATFORM_HELPER_TICKETS].find_one_and_update
    consume.return_value = {**TURN_DATA, "message": "", "files": [HELPER_IMAGE]}
    turn = asyncio.run(admit_platform_helper_turn(db, PlatformHelperAdmission(ticket=TICKET), USER, BEARER))
    assert turn.files[0].data == HELPER_PNG
    assert turn.user_message().endswith("Please help with the attached image.")
    assert "files" in consume.call_args.args[1]["$unset"]


@pytest.mark.parametrize(
    "file",
    [
        {**HELPER_IMAGE, "mime_type": "image/jpeg"},
        {**HELPER_IMAGE, "name": "../example.png"},
        {**HELPER_IMAGE, "data": "not-a-base64-image"},
        {**HELPER_IMAGE, "uri": "https://example.test/example.png"},
    ],
)
def test_ticket_rejects_invalid_image_data(file: dict[str, str]) -> None:
    with pytest.raises(ValidationError):
        PlatformHelperTurn.model_validate({**TURN_DATA, "files": [file]})


def test_platform_helper_stream_passes_images_to_the_multimodal_runtime(monkeypatch: pytest.MonkeyPatch) -> None:
    turn = PlatformHelperTurn.model_validate({**TURN_DATA, "files": [HELPER_IMAGE]})
    monkeypatch.setattr(chat_routes, "get_settings", lambda: SimpleNamespace(caipe_api_url="https://example.test"))
    monkeypatch.setattr(chat_routes, "admit_platform_helper_turn", AsyncMock(return_value=turn))
    received: dict[str, Any] = {}

    async def frames(**kwargs: Any) -> AsyncIterator[str]:
        received.update(kwargs)
        assert show_me.invoke({}) == {"targets": [NAVIGATION_TARGET]}
        yield "run started"

    monkeypatch.setattr(chat_routes, "_generate_sse_events", frames)

    async def read_response() -> list[str]:
        response = await chat_routes.start_platform_helper(
            PlatformHelperAdmission(ticket=TICKET), USER, SimpleNamespace(_db=MagicMock()),
        )
        return [frame async for frame in response.body_iterator]

    assert asyncio.run(read_response()) == ["run started"]
    assert received["files"] == turn.files
    assert received["session_id"] == turn.session_id("example")


async def test_private_resume_ticket_continues_the_same_subject_bound_helper_thread(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    change_id = "chg_20000000-0000-0000-0000-000000000000"
    resume_input = {key: value for key, value in TURN_DATA.items() if key != "message"}
    resume_input["resume_change_id"] = change_id
    turn = PlatformHelperTurn.model_validate(resume_input)
    for value in ({"message": TURN_DATA["message"]}, {"files": [HELPER_IMAGE]}, {"resume_change_id": "bad-id"}):
        with pytest.raises(ValidationError):
            PlatformHelperTurn.model_validate({**resume_input, **value})
    db = MagicMock()
    consume = db[PLATFORM_HELPER_TICKETS].find_one_and_update
    consume.return_value = resume_input
    admitted = await admit_platform_helper_turn(db, PlatformHelperAdmission(ticket=TICKET), USER, BEARER)
    assert admitted == turn
    assert "resume_change_id" in consume.call_args.args[1]["$unset"]

    monkeypatch.setattr(chat_routes, "get_settings", lambda: SimpleNamespace(caipe_api_url="https://example.test"))
    monkeypatch.setattr(chat_routes, "admit_platform_helper_turn", AsyncMock(return_value=turn))
    start = MagicMock()
    monkeypatch.setattr(chat_routes, "_generate_sse_events", start)
    received: dict[str, Any] = {}

    async def frames(**kwargs: Any) -> AsyncIterator[str]:
        received.update(kwargs)
        yield "resumed"

    monkeypatch.setattr(chat_routes, "_generate_resume_sse_events", frames)
    response = await chat_routes.start_platform_helper(
        PlatformHelperAdmission(ticket=TICKET), USER, SimpleNamespace(_db=db),
    )
    assert [frame async for frame in response.body_iterator] == ["resumed"]
    start.assert_not_called()
    assert json.loads(received["resume_data"]) == {"type": "platform_change", "change_id": change_id}
    assert received["session_id"] == PlatformHelperTurn.model_validate(TURN_DATA).session_id(USER.sub)
    assert "message" not in received and "files" not in received
