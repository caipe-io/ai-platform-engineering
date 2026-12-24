# Copyright 2025 CAIPE Contributors
# SPDX-License-Identifier: Apache-2.0
"""Tests for threaded Webex replies and Dynamic Agent streaming dispatch."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any
from types import SimpleNamespace

import httpx
import pytest

from ai_platform_engineering.integrations.webex_bot.app import WebexMessageResult
from ai_platform_engineering.integrations.webex_bot.a2a_client import (
    AgentAccessDeniedError,
    SSEEvent,
    SSEEventType,
    WebexSSEClient,
)
from ai_platform_engineering.integrations.webex_bot.utils.feedback import parse_thread_feedback
from ai_platform_engineering.integrations.webex_bot.utils.feedback_cards import CardVote
from ai_platform_engineering.integrations.webex_bot.utils.thread_ownership import ThreadOwnerCache
from ai_platform_engineering.integrations.webex_bot.webex_responder import (
    WebexResponder,
    WebexRestApi,
    WebexThreadedStreamDispatcher,
    _BOT_REPLY_MARKER,
    _agent_reply_markdown,
    _format_thread_context,
    _is_webex_bot_reply,
    _message_with_thread_context,
    _public_conversation_url,
)


@pytest.mark.parametrize("gateway_enabled", ["false", "true"])
def test_gateway_setting_is_independent_of_slack(monkeypatch: pytest.MonkeyPatch, gateway_enabled: str) -> None:
    monkeypatch.setenv("WEBEX_HARNESS_GATEWAY_ENABLED", gateway_enabled)
    monkeypatch.setenv("SLACK_HARNESS_GATEWAY_ENABLED", "false" if gateway_enabled == "true" else "true")
    dispatcher = WebexThreadedStreamDispatcher(webex_api=SimpleNamespace())
    assert dispatcher._sse_client.harness_gateway_enabled is (gateway_enabled == "true")


@dataclass
class FakeWebexApi:
    created: list[dict[str, Any]] = field(default_factory=list)
    updated: list[dict[str, Any]] = field(default_factory=list)
    messages_by_id: dict[str, dict[str, Any]] = field(default_factory=dict)
    thread_messages: list[dict[str, Any]] = field(default_factory=list)
    get_calls: list[str] = field(default_factory=list)
    list_calls: list[dict[str, Any]] = field(default_factory=list)

    def create_message(
        self,
        *,
        markdown: str,
        room_id: str | None = None,
        parent_id: str | None = None,
        person_id: str | None = None,
        attachments: list[dict[str, Any]] | None = None,
    ) -> str:
        record: dict[str, Any] = {"markdown": markdown}
        if room_id is not None:
            record["room_id"] = room_id
        if parent_id is not None:
            record["parent_id"] = parent_id
        if person_id is not None:
            record["person_id"] = person_id
        if attachments is not None:
            record["attachments"] = attachments
        self.created.append(record)
        return f"created-{len(self.created)}"

    def update_message(self, *, message_id: str, room_id: str, markdown: str) -> None:
        self.updated.append({"message_id": message_id, "room_id": room_id, "markdown": markdown})

    def get_message(self, *, message_id: str) -> dict[str, Any] | None:
        self.get_calls.append(message_id)
        return self.messages_by_id.get(message_id)

    def list_messages(
        self,
        *,
        room_id: str,
        parent_id: str | None = None,
        before_message_id: str | None = None,
        max_messages: int = 10,
    ) -> list[dict[str, Any]]:
        self.list_calls.append(
            {
                "room_id": room_id,
                "parent_id": parent_id,
                "before_message_id": before_message_id,
                "max_messages": max_messages,
            }
        )
        return self.thread_messages[:max_messages]


@dataclass
class FakeSseClient:
    events: list[SSEEvent]
    calls: list[dict[str, Any]] = field(default_factory=list)
    conversations: list[dict[str, Any]] = field(default_factory=list)
    conversation_metadata: dict[str, Any] = field(default_factory=dict)
    metadata_updates: list[dict[str, Any]] = field(default_factory=list)
    messages: list[dict[str, Any]] = field(default_factory=list)

    def get_agent_name(self, *, agent_id: str, bearer_token: str | None = None) -> str:
        return "Original Agent" if agent_id == "original-agent" else "Example Agent"

    def create_conversation(self, **kwargs: Any) -> dict[str, Any]:
        self.conversations.append(kwargs)
        return {
            "conversation_id": "server-conversation-id",
            "created": True,
            "metadata": self.conversation_metadata,
        }

    def stream_chat(self, **kwargs: Any):
        self.calls.append(kwargs)
        yield from self.events

    def update_conversation_metadata(
        self, conversation_id: str, metadata: dict[str, Any], bearer_token: str | None = None
    ) -> None:
        self.metadata_updates.append(
            {"conversation_id": conversation_id, "metadata": metadata, "bearer_token": bearer_token}
        )

    def add_message(self, **kwargs: Any) -> None:
        self.messages.append(kwargs)


class FailingThreadContextWebexApi(FakeWebexApi):
    def get_message(self, *, message_id: str) -> dict[str, Any] | None:
        raise RuntimeError("webex unavailable")


def _webex_timestamp(age: timedelta = timedelta()) -> str:
    return (datetime.now(timezone.utc) - age).isoformat().replace("+00:00", "Z")


def test_unlinked_user_gets_private_card_and_generic_thread_notice(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("APP_NAME", "Grid")
    api = FakeWebexApi()
    responder = WebexResponder(webex_api=api)
    event = {
        "data": {
            "id": "message-public-id",
            "webexRoomId": "room-public-id",
            "personId": "person-public-id",
        }
    }
    result = WebexMessageResult(
        allowed=False,
        dispatched=False,
        ignored=False,
        reason_code="WEBEX_USER_NOT_LINKED",
        deny_message="Your Webex account is not linked.",
        linking_url="http://localhost:3000/api/auth/webex-link?x=1",
    )

    asyncio.run(responder.reply_to_result(event, result))

    assert len(api.created) == 2
    direct_message = api.created[0]
    assert direct_message["person_id"] == "person-public-id"
    assert direct_message["markdown"] == "Link your Grid account to Webex to continue."
    card = direct_message["attachments"][0]["content"]
    assert card["type"] == "AdaptiveCard"
    assert card["body"][1]["text"] == "Verify your identity to interface with Grid agents."
    assert card["actions"][0] == {
        "type": "Action.OpenUrl",
        "title": "Link with SSO",
        "url": "http://localhost:3000/api/auth/webex-link?x=1",
    }

    group_notice = api.created[1]
    assert group_notice == {
        "room_id": "room-public-id",
        "parent_id": "message-public-id",
        "markdown": (
            "I sent you a 1:1 Webex message to link your Grid account. "
            "Complete linking there, then retry your request."
        ),
    }
    assert "webex-link" not in group_notice["markdown"]


def test_unlinked_user_does_not_get_duplicate_linking_cards_within_cooldown(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from ai_platform_engineering.integrations.webex_bot import webex_responder as responder_module

    monkeypatch.setenv("APP_NAME", "Grid")
    responder_module._recent_linking_cards_sent.clear()
    api = FakeWebexApi()
    responder = WebexResponder(webex_api=api)
    event = {
        "data": {
            "id": "message-public-id",
            "webexRoomId": "room-public-id",
            "personId": "person-public-id",
        }
    }
    result = WebexMessageResult(
        allowed=False,
        dispatched=False,
        ignored=False,
        reason_code="WEBEX_USER_NOT_LINKED",
        deny_message="Your Webex account is not linked.",
        linking_url="http://localhost:3000/api/auth/webex-link?x=1",
    )

    asyncio.run(responder.reply_to_result(event, result))
    asyncio.run(responder.reply_to_result(event, result))

    direct_messages = [msg for msg in api.created if msg.get("person_id")]
    thread_messages = [msg for msg in api.created if msg.get("room_id")]
    assert len(direct_messages) == 1
    assert len(thread_messages) == 2
    assert "card I sent earlier" in thread_messages[1]["markdown"]


def test_unlinked_user_does_not_get_duplicate_card_when_room_already_has_link_card(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from ai_platform_engineering.integrations.webex_bot import webex_responder as responder_module

    monkeypatch.setenv("APP_NAME", "Grid")
    responder_module._recent_linking_cards_sent.clear()
    api = FakeWebexApi(
        thread_messages=[
            {
                "markdown": "Link your Grid account to Webex to continue.",
                "created": _webex_timestamp(),
                "attachments": [
                    {
                        "content": {
                            "type": "AdaptiveCard",
                            "body": [{"text": "Link Grid to Webex"}],
                            "actions": [{"title": "Link with SSO"}],
                        }
                    }
                ],
            }
        ]
    )
    responder = WebexResponder(webex_api=api)
    event = {
        "data": {
            "id": "message-public-id",
            "webexRoomId": "room-public-id",
            "personId": "person-public-id",
        }
    }
    result = WebexMessageResult(
        allowed=False,
        dispatched=False,
        ignored=False,
        reason_code="WEBEX_USER_NOT_LINKED",
        deny_message="Your Webex account is not linked.",
        linking_url="http://localhost:3000/api/auth/webex-link?x=2",
    )

    asyncio.run(responder.reply_to_result(event, result))

    direct_messages = [msg for msg in api.created if msg.get("person_id")]
    assert direct_messages == []
    assert api.created == [
        {
            "room_id": "room-public-id",
            "parent_id": "message-public-id",
            "markdown": (
                "Your Webex account still needs to be linked to Grid. "
                "Open your **1:1 chat with me** and tap **Link with SSO** on the card I sent earlier "
                "(links expire after 10 minutes). After linking, retry here — no need to wait for a new card."
            ),
        }
    ]


def test_unlinked_user_gets_new_card_when_existing_card_is_expired(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from ai_platform_engineering.integrations.webex_bot import webex_responder as responder_module

    monkeypatch.setenv("APP_NAME", "Grid")
    responder_module._recent_linking_cards_sent.clear()
    api = FakeWebexApi(
        thread_messages=[
            {
                "markdown": "Link your Grid account to Webex to continue.",
                "created": _webex_timestamp(timedelta(minutes=11)),
                "attachments": [
                    {
                        "content": {
                            "type": "AdaptiveCard",
                            "body": [{"text": "Link Grid to Webex"}],
                            "actions": [{"title": "Link with SSO"}],
                        }
                    }
                ],
            }
        ]
    )
    responder = WebexResponder(webex_api=api)
    event = {
        "data": {
            "id": "message-public-id",
            "webexRoomId": "room-public-id",
            "personId": "person-public-id",
        }
    }
    result = WebexMessageResult(
        allowed=False,
        dispatched=False,
        ignored=False,
        reason_code="WEBEX_USER_NOT_LINKED",
        deny_message="Your Webex account is not linked.",
        linking_url="http://localhost:3000/api/auth/webex-link?x=3",
    )

    asyncio.run(responder.reply_to_result(event, result))

    direct_messages = [msg for msg in api.created if msg.get("person_id")]
    assert len(direct_messages) == 1
    assert direct_messages[0]["attachments"][0]["content"]["actions"][0]["url"].endswith("x=3")


def test_unlinked_user_dm_failure_does_not_post_signed_link_publicly(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from ai_platform_engineering.integrations.webex_bot import webex_responder as responder_module

    monkeypatch.setenv("APP_NAME", "Grid")
    responder_module._recent_linking_cards_sent.clear()

    class FailingDirectMessageApi(FakeWebexApi):
        def create_message(self, **kwargs: Any) -> str:
            if kwargs.get("person_id"):
                raise RuntimeError("dm failed")
            return super().create_message(**kwargs)

    api = FailingDirectMessageApi()
    responder = WebexResponder(webex_api=api)
    event = {
        "data": {
            "id": "message-public-id",
            "webexRoomId": "room-public-id",
            "personId": "person-public-id",
        }
    }
    result = WebexMessageResult(
        allowed=False,
        dispatched=False,
        ignored=False,
        reason_code="WEBEX_USER_NOT_LINKED",
        deny_message="Your Webex account is not linked.",
        linking_url="http://localhost:3000/api/auth/webex-link?x=1",
    )

    asyncio.run(responder.reply_to_result(event, result))

    assert api.created == [
        {
            "room_id": "room-public-id",
            "parent_id": "message-public-id",
            "markdown": (
                "I could not send you a 1:1 Webex linking message. Open Grid and "
                "try account linking, then retry your request."
            ),
        }
    ]
    assert "webex-link" not in api.created[0]["markdown"]


def test_unlinked_explicit_mention_gets_fallback_text_when_linking_url_mint_fails() -> None:
    api = FakeWebexApi()
    responder = WebexResponder(webex_api=api)
    event = {
        "data": {
            "id": "message-public-id",
            "webexRoomId": "room-public-id",
            "personId": "person-public-id",
        }
    }
    result = WebexMessageResult(
        allowed=False,
        dispatched=False,
        ignored=False,
        reason_code="WEBEX_USER_NOT_LINKED",
        deny_message="Your Webex account is not linked.",
        linking_url=None,
        explicit_invocation=True,
    )

    asyncio.run(responder.reply_to_result(event, result))

    assert api.created == [
        {
            "room_id": "room-public-id",
            "parent_id": "message-public-id",
            "markdown": (
                "Your Webex account could not be linked because the bot is "
                "not configured to mint linking URLs. Please contact your admin."
            ),
        }
    ]


def test_unlinked_passive_message_stays_silent_when_linking_url_mint_fails() -> None:
    api = FakeWebexApi()
    responder = WebexResponder(webex_api=api)
    event = {
        "data": {
            "id": "message-public-id",
            "webexRoomId": "room-public-id",
            "personId": "person-public-id",
        }
    }
    result = WebexMessageResult(
        allowed=False,
        dispatched=False,
        ignored=False,
        reason_code="WEBEX_USER_NOT_LINKED",
        deny_message="Your Webex account is not linked.",
        linking_url=None,
        explicit_invocation=False,
    )

    asyncio.run(responder.reply_to_result(event, result))

    assert api.created == []


def test_reason_code_fallback_is_user_friendly() -> None:
    api = FakeWebexApi()
    responder = WebexResponder(webex_api=api)
    event = {
        "data": {
            "id": "message-public-id",
            "webexRoomId": "room-public-id",
        }
    }
    result = WebexMessageResult(
        allowed=False,
        dispatched=False,
        ignored=False,
        reason_code="WEBEX_OBO_FAILED",
        explicit_invocation=True,
    )

    asyncio.run(responder.reply_to_result(event, result))

    assert api.created == [
        {
            "room_id": "room-public-id",
            "parent_id": "message-public-id",
            "markdown": (
                "I couldn't start your CAIPE session for this Webex space. "
                "Ask an admin to refresh this space's team setup in CAIPE."
            ),
        }
    ]
    assert "WEBEX_OBO_FAILED" not in api.created[0]["markdown"]


def test_threaded_stream_dispatcher_updates_reply_from_sse_events() -> None:
    api = FakeWebexApi()
    sse = FakeSseClient(
        events=[
            SSEEvent(SSEEventType.TEXT_MESSAGE_CONTENT, delta="hello "),
            SSEEvent(SSEEventType.TEXT_MESSAGE_CONTENT, delta="world"),
            SSEEvent(SSEEventType.RUN_FINISHED),
        ]
    )
    dispatcher = WebexThreadedStreamDispatcher(
        webex_api=api,
        sse_client=sse,
        update_every_chars=1,
    )

    asyncio.run(
        dispatcher(
            {
                "person_id": "person-public-id",
                "space_id": "6f91b070-531a-11f1-926d-6fd3c20dfdc4",
                "webex_room_id": "room-public-id",
                "message_id": "message-public-id",
                "text": "neo-coder hello",
                "agent_id": "incident-agent",
                "obo_token": "obo-access-token",
            }
        )
    )

    assert api.created == [
        {
            "room_id": "room-public-id",
            "parent_id": "message-public-id",
            "markdown": (
                "Working on it...\n\n"
                "Agent: Example Agent • **Mention @CAIPE to continue**"
                f"{_BOT_REPLY_MARKER}"
            ),
        }
    ]
    assert api.updated[-1] == {
        "message_id": "created-1",
        "room_id": "room-public-id",
        "markdown": (
            "hello world\n\n"
            "Agent: Example Agent • **Mention @CAIPE to continue**"
            f"{_BOT_REPLY_MARKER}"
        ),
    }
    assert sse.conversations == [
        {
            "title": "neo-coder hello",
            "agent_id": "incident-agent",
            "idempotency_key": "webex:6f91b070-531a-11f1-926d-6fd3c20dfdc4:message-public-id",
            "metadata": {
                "surface": "webex",
                "webex_space_id": "6f91b070-531a-11f1-926d-6fd3c20dfdc4",
                "webex_message_id": "message-public-id",
                "webex_room_id": "room-public-id",
                "webex_is_direct": False,
                "owner_connector_id": "person-public-id",
            },
            "bearer_token": "obo-access-token",
        }
    ]
    assert sse.calls[0]["conversation_id"] == "server-conversation-id"
    assert sse.calls[0]["agent_id"] == "incident-agent"
    assert sse.calls[0]["bearer_token"] == "obo-access-token"
    assert sse.calls[0]["client_context"] == {
        "source": "webex",
        "surface": "webex",
        "webex_space_id": "6f91b070-531a-11f1-926d-6fd3c20dfdc4",
        "webex_message_id": "message-public-id",
        "webex_room_id": "room-public-id",
        "webex_is_direct": False,
        "webex_thread_parent_id": "message-public-id",
        # Phase 1 channel-derived team binding (spec FR-016/FR-017):
        "channel_id": "6f91b070-531a-11f1-926d-6fd3c20dfdc4",
        "surface_kind": "channel",
    }


@pytest.mark.parametrize("is_direct", [False, True])
@pytest.mark.parametrize(("hint_setting", "signing_enabled", "expect_hint"), [
    (None, True, False),
    ("false", True, False),
    ("true", False, False),
    ("true", True, True),
])
def test_dispatcher_uses_distinct_agent_and_catalog_bot_names(
    monkeypatch: pytest.MonkeyPatch, is_direct: bool, hint_setting: str | None,
    signing_enabled: bool, expect_hint: bool,
) -> None:
    if hint_setting is None:
        monkeypatch.delenv("WEBEX_FEEDBACK_HINT_ENABLED", raising=False)
    else:
        monkeypatch.setenv("WEBEX_FEEDBACK_HINT_ENABLED", hint_setting)
    monkeypatch.setenv("APP_NAME", "Fallback App")
    monkeypatch.setenv("WEBEX_LINK_HMAC_SECRET", "example-webex-signing-key-for-test" if signing_enabled else "")
    monkeypatch.setenv(
        "WEBEX_INTEGRATION_BOTS_JSON",
        json.dumps(
            [
                {
                    "id": "secondary",
                    "name": "Example Bot (example-bot@example.com)",
                    "tokenEnv": "SECONDARY_TOKEN",
                    "spaces": {"accessMode": "allowlist"},
                    "directMessages": {"accessMode": "allowlist"},
                }
            ]
        ),
    )
    api = FakeWebexApi()
    sse = FakeSseClient(
        events=[
            SSEEvent(SSEEventType.TEXT_MESSAGE_CONTENT, delta="hello "),
            SSEEvent(SSEEventType.TEXT_MESSAGE_CONTENT, delta="world"),
            SSEEvent(SSEEventType.RUN_FINISHED),
        ]
    )
    dispatcher = WebexThreadedStreamDispatcher(
        webex_api=api, sse_client=sse, update_every_chars=1
    )

    asyncio.run(
        dispatcher(
            {
                "bot_id": "secondary",
                "person_id": "example-person-id",
                "space_id": "example-space-id",
                "webex_room_id": "example-room-id",
                "message_id": "example-message-id",
                "text": "hello",
                "agent_id": "example-agent",
                "obo_token": "example-access-token",
                "is_direct": is_direct,
            }
        )
    )

    footer = "Agent: Example Agent"
    if not is_direct:
        footer += " • **Mention @Example Bot to continue**"
    mention = " mentioning @Example Bot" if not is_direct else ""
    feedback = f"\n\nFor feedback, reply in this thread{mention} with `correction: …` or `👎 …`."
    if not expect_hint:
        feedback = ""
    assert api.created[0]["markdown"] == f"Working on it...\n\n{footer}{_BOT_REPLY_MARKER}"
    assert api.updated[-1]["markdown"] == f"hello world\n\n{footer}{feedback}{_BOT_REPLY_MARKER}"
    for reply in [*api.created, *api.updated]:
        assert footer in reply["markdown"]
        if not expect_hint:
            assert "For feedback," not in reply["markdown"]
        assert "example-bot@example.com" not in reply["markdown"]
        assert "Fallback App" not in reply["markdown"]
        assert "example-agent" not in reply["markdown"]
        if is_direct:
            assert "Mention @" not in reply["markdown"]
    assert sse.conversations[0]["agent_id"] == "example-agent"
    assert sse.calls[0]["agent_id"] == "example-agent"


def test_dispatcher_continues_when_agent_name_lookup_raises(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    api = FakeWebexApi()
    sse = FakeSseClient(events=[
        SSEEvent(SSEEventType.TEXT_MESSAGE_CONTENT, delta="hello world"),
        SSEEvent(SSEEventType.RUN_FINISHED),
    ])

    def fail_lookup(**kwargs: Any) -> str:
        raise RuntimeError("example-sensitive-detail")

    monkeypatch.setattr(sse, "get_agent_name", fail_lookup)
    dispatcher = WebexThreadedStreamDispatcher(webex_api=api, sse_client=sse)
    asyncio.run(dispatcher({
        "space_id": "example-space-id",
        "webex_room_id": "example-room-id",
        "message_id": "example-message-id",
        "text": "hello",
        "agent_id": "example-agent",
        "obo_token": "example-access-token",
        "is_direct": True,
    }))

    assert sse.calls[0]["agent_id"] == "example-agent"
    assert api.created[0]["markdown"] == f"Working on it...\n\nAgent: Assistant{_BOT_REPLY_MARKER}"
    assert api.updated[-1]["markdown"] == f"hello world\n\nAgent: Assistant{_BOT_REPLY_MARKER}"
    assert len(sse.messages) == 2
    assert "Agent display-name lookup failed (type=RuntimeError)" in caplog.text
    assert "example-sensitive-detail" not in caplog.text


def test_reply_footer_collapses_line_breaks_in_the_agent_name() -> None:
    reply = _agent_reply_markdown(" Example\nAgent\r\n\t", "Answer", bot_name="Example Bot")
    assert reply == f"Answer\n\nAgent: Example Agent • **Mention @Example Bot to continue**{_BOT_REPLY_MARKER}"


@pytest.mark.parametrize(("is_direct", "response_code", "response", "acknowledgment"), [
    (False, 200, {"success": True, "suggestionQueued": True}, "draft a suggestion"),
    (True, 200, {"success": True, "suggestionQueued": False}, "Your feedback was recorded."),
    (False, 403, {"success": False}, "I couldn't save your feedback."),
])
def test_thread_feedback_submits_only_a_signed_feedback_request(
    monkeypatch: pytest.MonkeyPatch, is_direct: bool, response_code: int,
    response: dict[str, bool], acknowledgment: str,
) -> None:
    secret = "example-webex-signing-key-for-test"
    monkeypatch.setenv("WEBEX_FEEDBACK_HINT_ENABLED", "false")
    monkeypatch.setenv("WEBEX_LINK_HMAC_SECRET", secret)
    api = FakeWebexApi()
    requests: list[httpx.Request] = []

    def handle_request(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(response_code, json=response)

    with httpx.Client(transport=httpx.MockTransport(handle_request)) as http_client:
        client = WebexSSEClient("https://example.test", http_client=http_client)
        dispatcher = WebexThreadedStreamDispatcher(webex_api=api, sse_client=client)
        asyncio.run(dispatcher({
            "space_id": "example-space", "webex_room_id": "example-room", "bot_id": "primary",
            "workspace_id": "example-workspace", "message_id": "example-correction", "thread_parent_id": "example-root",
            "text": "correction: Use the secondary region.", "feedback_reason": "Use the secondary region.",
            "agent_id": "example-agent", "obo_token": "example-obo", "is_direct": is_direct,
        }))

    (request,) = requests
    assert request.method == "POST"
    assert request.url.path == "/api/feedback"
    assert request.headers["Authorization"] == "Bearer example-obo"
    assert json.loads(request.content) == {
        "source": "webex", "feedbackType": "dislike", "value": "thread_correction", "reason": "Use the secondary region.",
        "workspaceId": "example-workspace", "botId": "primary", "channelId": "example-space", "threadTs": "example-root",
        "messageId": "example-correction", "agentId": "example-agent",
    }
    encoded = request.headers["x-caipe-webex-context"]
    proof = json.loads(base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)))
    assert proof == {
        "version": 1, "client": "webex", "kind": "direct" if is_direct else "group", "roomId": "example-room",
        "spaceId": "example-space", "threadId": "example-root", "conversationId": "webex:primary:example-space:example-root",
        "agentId": "example-agent", "method": "POST", "path": "/api/feedback", "iat": proof["iat"], "botId": "primary",
        "bodyHash": hashlib.sha256(request.content).hexdigest(), "tokenHash": hashlib.sha256(b"example-obo").hexdigest(),
    }
    assert request.headers["x-caipe-webex-signature"] == hmac.new(
        secret.encode(), f"caipe.webex.assistant.v1\n{encoded}".encode(), hashlib.sha256,
    ).hexdigest()
    assert api.created[0]["parent_id"] == "example-root"
    assert acknowledgment in api.created[0]["markdown"]
    assert "Use the secondary region" not in api.created[0]["markdown"]
    assert not api.list_calls


@pytest.mark.parametrize(("text", "expected"), [
    ("Please update the example.", None),
    ("@Example Bot correction:", ""),
    ("@Example Bot 👎 Use the secondary region.", "Use the secondary region."),
])
def test_parse_thread_feedback_distinguishes_empty_command_from_regular_message(
    text: str, expected: str | None,
) -> None:
    assert parse_thread_feedback(text, "Example Bot") == expected


@pytest.mark.parametrize(("parent_id", "reason", "instruction"), [
    (None, "Example feedback", "Reply in the thread"),
    ("example-root", "", "Add what I got wrong"),
    ("example-root", "Example feedback", "Feedback is unavailable here"),
])
def test_incomplete_or_unsigned_feedback_stays_out_of_chat(
    monkeypatch: pytest.MonkeyPatch, parent_id: str | None, reason: str, instruction: str,
) -> None:
    monkeypatch.delenv("WEBEX_LINK_HMAC_SECRET", raising=False)
    api = FakeWebexApi()

    def reject_request(request: httpx.Request) -> httpx.Response:
        raise AssertionError(f"Unexpected request {request.url.path}")

    with httpx.Client(transport=httpx.MockTransport(reject_request)) as http_client:
        dispatcher = WebexThreadedStreamDispatcher(
            webex_api=api, sse_client=WebexSSEClient("https://example.test", http_client=http_client),
        )
        asyncio.run(dispatcher({
            "space_id": "example-space", "webex_room_id": "example-room", "bot_id": "primary",
            "workspace_id": "example-workspace", "message_id": "example-correction", "thread_parent_id": parent_id,
            "text": f"👎 {reason}", "feedback_reason": reason, "agent_id": "example-agent", "obo_token": "example-obo",
        }))
    assert instruction in api.created[0]["markdown"]


@pytest.mark.parametrize(("is_direct", "thread_owner", "guidance_applied"), [
    (False, "example-agent", True),
    (False, "other-agent", False),
    (True, "example-agent", False),
])
def test_webex_thread_context_excludes_feedback_and_scopes_owner_guidance(
    is_direct: bool, thread_owner: str, guidance_applied: bool,
) -> None:
    api = FakeWebexApi(thread_messages=[
        {"id": "example-correction", "text": "Example Bot correction: Private correction"},
        {"id": "example-dislike", "text": "@Example Bot 👎 Private feedback"},
        {"id": "example-ack", "markdown": f"Feedback sent.{_BOT_REPLY_MARKER}"},
        {"id": "example-prompt", "text": "Existing request"},
    ])
    sse = FakeSseClient(
        events=[SSEEvent(SSEEventType.RUN_FINISHED)],
        conversation_metadata={"thread_owner_agent_id": thread_owner},
    )
    dispatcher = WebexThreadedStreamDispatcher(webex_api=api, sse_client=sse, thread_owner_cache=ThreadOwnerCache())
    asyncio.run(dispatcher({
        "space_id": "example-space", "webex_room_id": "example-room", "bot_id": "primary",
        "bot_display_name": "Example Bot", "message_id": "example-message", "thread_parent_id": "example-root",
        "text": "Current request", "agent_id": "example-agent", "obo_token": "example-obo",
        "is_direct": is_direct, "channel_instructions": "Use <example>.",
    }))
    request = sse.calls[0]["message"]
    assert "Current request" in request
    assert "Existing request" in request
    assert "Private" not in request
    assert "Feedback sent" not in request
    assert ("<channel_guidance>Use &lt;example&gt;.</channel_guidance>" in request) is guidance_applied
    assert sse.messages[0]["content"] == "Current request"


def test_threaded_stream_dispatcher_tags_message_turns_with_webex_source() -> None:
    """A successful Webex dispatch records source="webex" message turns.

    Mirrors the Slack bot's equivalent per-turn tagging (source="slack") so
    Insights can count Webex activity the same way as web and Slack.
    """
    api = FakeWebexApi()
    sse = FakeSseClient(
        events=[
            SSEEvent(SSEEventType.TEXT_MESSAGE_CONTENT, delta="hello"),
            SSEEvent(SSEEventType.RUN_FINISHED),
        ]
    )
    dispatcher = WebexThreadedStreamDispatcher(
        webex_api=api,
        sse_client=sse,
        update_every_chars=1,
    )

    asyncio.run(
        dispatcher(
            {
                "space_id": "space-id",
                "webex_room_id": "room-id",
                "message_id": "trigger-message-id",
                "text": "neo-coder hello",
                "agent_id": "incident-agent",
                "obo_token": "obo-access-token",
            }
        )
    )

    assert len(sse.messages) == 2
    user_turn, assistant_turn = sse.messages
    assert user_turn["conversation_id"] == "server-conversation-id"
    assert user_turn["message_id"] == "webex-server-conversation-id-trigger-message-id-user"
    assert user_turn["role"] == "user"
    assert user_turn["metadata"]["source"] == "webex"
    assert user_turn["metadata"]["agent_id"] == "incident-agent"
    assert user_turn["metadata"]["webex_space_id"] == "space-id"
    assert user_turn["metadata"]["webex_room_id"] == "room-id"
    assert user_turn["metadata"]["webex_thread_parent_id"] == "trigger-message-id"
    assert user_turn["metadata"]["webex_message_id"] == "trigger-message-id"
    assert user_turn["metadata"]["webex_is_direct"] is False
    assert user_turn["bearer_token"] == "obo-access-token"

    assert assistant_turn["role"] == "assistant"
    assert assistant_turn["metadata"]["source"] == "webex"
    assert assistant_turn["metadata"]["is_final"] is True
    assert isinstance(assistant_turn["metadata"]["latency_ms"], int)


def test_threaded_stream_dispatcher_tags_direct_messages_as_is_direct() -> None:
    """A Webex 1:1 DM propagates ``is_direct`` into conversation and turn metadata.

    Insights must be able to tell DM conversations apart from real spaces so it
    can exclude them from the Top Spaces / Configured Spaces breakdowns while
    still counting their activity in aggregate totals.
    """
    api = FakeWebexApi()
    sse = FakeSseClient(events=[SSEEvent(SSEEventType.RUN_FINISHED)])
    dispatcher = WebexThreadedStreamDispatcher(webex_api=api, sse_client=sse)

    asyncio.run(
        dispatcher(
            {
                "space_id": "dm-space-id",
                "webex_room_id": "dm-room-id",
                "message_id": "dm-message-id",
                "text": "neo-coder hello",
                "agent_id": "incident-agent",
                "obo_token": "obo-access-token",
                "is_direct": True,
            }
        )
    )

    assert sse.conversations[0]["metadata"]["webex_is_direct"] is True
    user_turn, _assistant_turn = sse.messages
    assert user_turn["metadata"]["webex_is_direct"] is True


def test_threaded_stream_dispatcher_does_not_tag_message_turns_on_denied_agent() -> None:
    """No message-turn rows are recorded when the agent access is denied."""

    class DenyingSseClient(FakeSseClient):
        def stream_chat(self, **kwargs: Any):
            self.calls.append(kwargs)
            raise AgentAccessDeniedError("incident-agent")
            yield  # pragma: no cover - unreachable, keeps this a generator

    api = FakeWebexApi()
    sse = DenyingSseClient(events=[])
    dispatcher = WebexThreadedStreamDispatcher(webex_api=api, sse_client=sse)

    asyncio.run(
        dispatcher(
            {
                "space_id": "space-id",
                "webex_room_id": "room-id",
                "message_id": "trigger-message-id",
                "text": "neo-coder hello",
                "agent_id": "incident-agent",
                "obo_token": "obo-access-token",
            }
        )
    )

    assert sse.messages == []


def test_threaded_stream_dispatcher_reuses_root_parent_for_thread_replies() -> None:
    api = FakeWebexApi()
    sse = FakeSseClient(events=[SSEEvent(SSEEventType.RUN_FINISHED)])
    dispatcher = WebexThreadedStreamDispatcher(
        webex_api=api,
        sse_client=sse,
    )

    asyncio.run(
        dispatcher(
            {
                "space_id": "6f91b070-531a-11f1-926d-6fd3c20dfdc4",
                "webex_room_id": "room-public-id",
                "message_id": "reply-message-public-id",
                "thread_parent_id": "root-message-public-id",
                "text": "neo-coder show my jira profile",
                "agent_id": "incident-agent",
                "obo_token": "obo-access-token",
            }
        )
    )

    assert api.created[0] == {
        "room_id": "room-public-id",
        "parent_id": "root-message-public-id",
        "markdown": (
            "Working on it...\n\n"
            "Agent: Example Agent • **Mention @CAIPE to continue**"
            f"{_BOT_REPLY_MARKER}"
        ),
    }
    assert sse.conversations[0]["idempotency_key"] == (
        "webex:6f91b070-531a-11f1-926d-6fd3c20dfdc4:root-message-public-id"
    )
    assert sse.calls[0]["client_context"] == {
        "source": "webex",
        "surface": "webex",
        "webex_space_id": "6f91b070-531a-11f1-926d-6fd3c20dfdc4",
        "webex_message_id": "reply-message-public-id",
        "webex_room_id": "room-public-id",
        "webex_is_direct": False,
        "webex_thread_parent_id": "root-message-public-id",
        # Phase 1 channel-derived team binding (spec FR-016/FR-017):
        "channel_id": "6f91b070-531a-11f1-926d-6fd3c20dfdc4",
        "surface_kind": "channel",
        "thread_ts": "root-message-public-id",
    }


def test_threaded_stream_dispatcher_pins_new_thread_to_first_responding_agent() -> None:
    """The first agent to respond in a thread claims ownership.

    Ownership is persisted to conversation metadata so a later change to
    the space's agent route does not redirect this thread — mirroring
    Slack's thread-owner pinning.
    """
    api = FakeWebexApi()
    sse = FakeSseClient(events=[SSEEvent(SSEEventType.RUN_FINISHED)])
    dispatcher = WebexThreadedStreamDispatcher(
        webex_api=api,
        sse_client=sse,
        thread_owner_cache=ThreadOwnerCache(),
    )

    asyncio.run(
        dispatcher(
            {
                "space_id": "space-id",
                "webex_room_id": "room-public-id",
                "message_id": "reply-message-id",
                "thread_parent_id": "root-message-id",
                "text": "neo-coder show my jira profile",
                "agent_id": "incident-agent",
                "obo_token": "obo-access-token",
            }
        )
    )

    assert sse.calls[0]["agent_id"] == "incident-agent"
    assert sse.metadata_updates == [
        {
            "conversation_id": "server-conversation-id",
            "metadata": {"thread_owner_agent_id": "incident-agent"},
            "bearer_token": "obo-access-token",
        }
    ]


def test_threaded_stream_dispatcher_pins_root_message_to_its_agent() -> None:
    """A root (non-reply) message also claims ownership for its thread."""
    api = FakeWebexApi()
    sse = FakeSseClient(events=[SSEEvent(SSEEventType.RUN_FINISHED)])
    dispatcher = WebexThreadedStreamDispatcher(
        webex_api=api,
        sse_client=sse,
        thread_owner_cache=ThreadOwnerCache(),
    )

    asyncio.run(
        dispatcher(
            {
                "space_id": "space-id",
                "webex_room_id": "room-public-id",
                "message_id": "root-message-id",
                "text": "neo-coder hello",
                "agent_id": "incident-agent",
                "obo_token": "obo-access-token",
            }
        )
    )

    assert sse.metadata_updates == [
        {
            "conversation_id": "server-conversation-id",
            "metadata": {"thread_owner_agent_id": "incident-agent"},
            "bearer_token": "obo-access-token",
        }
    ]


def test_threaded_stream_dispatcher_overrides_reconfigured_space_route_for_existing_thread() -> None:
    """A follow-up in an already-owned thread stays with the original agent.

    Simulates an admin changing the space's agent route between the first
    and second message in the same Webex thread: the runtime gate resolves
    the new route (``agent_id="new-agent"``), but the conversation already
    carries a persisted ``thread_owner_agent_id`` from the first reply, so
    the dispatcher must override back to the original owner *before* the
    placeholder is created — the owner should be shown from the very first
    message, with no create-then-correct flash.
    """
    api = FakeWebexApi()
    sse = FakeSseClient(
        events=[SSEEvent(SSEEventType.RUN_FINISHED)],
        conversation_metadata={"thread_owner_agent_id": "original-agent"},
    )
    dispatcher = WebexThreadedStreamDispatcher(
        webex_api=api,
        sse_client=sse,
        thread_owner_cache=ThreadOwnerCache(),
    )

    asyncio.run(
        dispatcher(
            {
                "space_id": "space-id",
                "webex_room_id": "room-public-id",
                "message_id": "reply-message-id",
                "thread_parent_id": "root-message-id",
                "text": "neo-coder follow up",
                "agent_id": "new-agent",
                "obo_token": "obo-access-token",
            }
        )
    )

    assert sse.calls[0]["agent_id"] == "original-agent"
    # The bot identity stays visible while routing uses the pinned agent.
    assert len(api.created) == 1
    assert api.created[0]["markdown"].startswith(
        "Working on it...\n\nAgent: Original Agent • **Mention @CAIPE to continue**"
    )
    assert api.updated[-1]["markdown"].startswith("Done.\n\nAgent: Original Agent • **Mention @CAIPE to continue**")
    # Ownership was already persisted — no redundant metadata write.
    assert sse.metadata_updates == []


def test_threaded_stream_dispatcher_posts_fresh_error_when_conversation_setup_fails() -> None:
    """A failure while resolving ownership/conversation setup still notifies the user.

    Because ownership is now resolved before the placeholder is created, a
    failure in that earlier step (e.g. conversation creation) means no
    placeholder exists yet. The dispatcher must post a fresh error message
    instead of trying to edit a message_id that was never created.
    """

    class FailingConversationSseClient(FakeSseClient):
        def create_conversation(self, **kwargs: Any) -> dict[str, Any]:
            raise AgentAccessDeniedError("incident-agent")

    api = FakeWebexApi()
    sse = FailingConversationSseClient(events=[])
    dispatcher = WebexThreadedStreamDispatcher(webex_api=api, sse_client=sse)

    asyncio.run(
        dispatcher(
            {
                "space_id": "space-id",
                "webex_room_id": "room-id",
                "message_id": "trigger-message-id",
                "text": "neo-coder hello",
                "agent_id": "incident-agent",
                "obo_token": "obo-access-token",
            }
        )
    )

    # No placeholder was ever created, so the error is posted as a fresh
    # message rather than an update to a nonexistent message_id.
    assert api.updated == []
    assert len(api.created) == 1
    assert api.created[0]["room_id"] == "room-id"
    assert api.created[0]["parent_id"] == "trigger-message-id"
    assert "don't have permission" in api.created[0]["markdown"]


def test_threaded_stream_dispatcher_uses_in_memory_owner_cache_before_server_metadata() -> None:
    """The in-memory cache resolves ownership on the hot path.

    A second reply in the same thread is pinned to the agent recorded by
    the first reply's in-memory claim, even though the fake SSE client's
    conversation metadata never reflects a persisted owner (it is only
    updated in a real deployment after a successful PATCH).
    """
    api = FakeWebexApi()
    sse = FakeSseClient(events=[SSEEvent(SSEEventType.RUN_FINISHED)])
    cache = ThreadOwnerCache()
    dispatcher = WebexThreadedStreamDispatcher(
        webex_api=api,
        sse_client=sse,
        thread_owner_cache=cache,
    )

    first_payload = {
        "space_id": "space-id",
        "webex_room_id": "room-public-id",
        "message_id": "reply-1",
        "thread_parent_id": "root-message-id",
        "text": "neo-coder first",
        "agent_id": "agent-a",
        "obo_token": "obo-access-token",
    }
    second_payload = {**first_payload, "message_id": "reply-2", "agent_id": "agent-b"}

    asyncio.run(dispatcher(first_payload))
    asyncio.run(dispatcher(second_payload))

    assert sse.calls[0]["agent_id"] == "agent-a"
    assert sse.calls[1]["agent_id"] == "agent-a"


def test_threaded_stream_dispatcher_includes_bounded_thread_context_in_agent_prompt() -> None:
    api = FakeWebexApi(
        messages_by_id={
            "root-message-public-id": {
                "id": "root-message-public-id",
                "text": "original incident details",
                "personEmail": "alice@example.com",
            }
        },
        thread_messages=[
            {
                "id": "newer-reply-public-id",
                "parentId": "root-message-public-id",
                "text": "second follow-up",
                "personEmail": "carol@example.com",
            },
            {
                "id": "older-reply-public-id",
                "parentId": "root-message-public-id",
                "text": "first follow-up",
                "personEmail": "bob@example.com",
            },
            {
                "id": "bot-reply-public-id",
                "parentId": "root-message-public-id",
                "markdown": (
                    "prior bot answer\n\n"
                    "_Agent: incident-agent_ • **Mention @CAIPE to continue**"
                    f"{_BOT_REPLY_MARKER}"
                ),
                "personEmail": "bot@example.com",
            },
        ],
    )
    sse = FakeSseClient(events=[SSEEvent(SSEEventType.RUN_FINISHED)])
    dispatcher = WebexThreadedStreamDispatcher(
        webex_api=api,
        sse_client=sse,
    )

    asyncio.run(
        dispatcher(
            {
                "space_id": "6f91b070-531a-11f1-926d-6fd3c20dfdc4",
                "webex_room_id": "room-public-id",
                "message_id": "current-reply-public-id",
                "thread_parent_id": "root-message-public-id",
                "text": "what changed?",
                "agent_id": "incident-agent",
                "obo_token": "obo-access-token",
            }
        )
    )

    assert api.get_calls == ["root-message-public-id"]
    assert api.list_calls == [
        {
            "room_id": "room-public-id",
            "parent_id": "root-message-public-id",
            "before_message_id": "current-reply-public-id",
            "max_messages": 9,
        }
    ]
    assert sse.calls[0]["message"] == (
        "Webex thread context (oldest to newest, excluding the current request):\n"
        "- alice@example.com: original incident details\n"
        "- bob@example.com: first follow-up\n"
        "- carol@example.com: second follow-up\n\n"
        "Current Webex request:\n"
        "what changed?"
    )
    assert "prior bot answer" not in sse.calls[0]["message"]


@pytest.mark.parametrize("parent_status", [404, None], ids=["not-found", "timeout"])
def test_thread_context_uses_replies_when_parent_fetch_fails(
    parent_status: int | None, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("WEBEX_THREAD_CONTEXT_ENABLED", "true")
    monkeypatch.setenv("WEBEX_THREAD_CONTEXT_MAX_MESSAGES", "10")
    requests: list[httpx.Request] = []

    def handle_request(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        if request.url.path == "/messages/root-message-id":
            if parent_status is None:
                raise httpx.ReadTimeout("parent fetch timed out", request=request)
            return httpx.Response(parent_status)
        assert request.url.path == "/messages"
        assert dict(request.url.params) == {
            "roomId": "room-id",
            "parentId": "root-message-id",
            "beforeMessage": "current-message-id",
            "max": "10",
        }
        return httpx.Response(
            200,
            json={
                "items": [
                    {"id": "current-message-id", "text": "create an issue"},
                    {"id": "newer-reply-id", "text": "Add a settings tab", "personEmail": "bob@example.com"},
                    {"id": "bot-reply-id", "markdown": f"prior bot answer{_BOT_REPLY_MARKER}"},
                    {"id": "older-reply-id", "text": "Remove the duplicate button", "personEmail": "alice@example.com"},
                ]
            },
        )

    with httpx.Client(transport=httpx.MockTransport(handle_request)) as client:
        api = WebexRestApi(access_token="example-token", base_url="https://webex.example.test", http_client=client)
        prompt = _message_with_thread_context(
            api,
            room_id="room-id",
            parent_id="root-message-id",
            message_id="current-message-id",
            text="create an issue",
        )

    assert len(requests) == 2
    assert prompt == (
        "Webex thread context (oldest to newest, excluding the current request):\n"
        "- alice@example.com: Remove the duplicate button\n"
        "- bob@example.com: Add a settings tab\n\n"
        "Current Webex request:\n"
        "create an issue"
    )


@pytest.mark.parametrize("parent_status", [200, 404], ids=["parent-retained", "no-history"])
def test_thread_context_preserves_available_context_when_replies_fetch_fails(
    parent_status: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("WEBEX_THREAD_CONTEXT_ENABLED", "true")
    requests: list[httpx.Request] = []

    def handle_request(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        if request.url.path == "/messages/root-message-id":
            return httpx.Response(
                parent_status,
                json={"id": "root-message-id", "text": "original incident details", "personEmail": "alice@example.com"},
            )
        assert request.url.path == "/messages"
        return httpx.Response(503)

    with httpx.Client(transport=httpx.MockTransport(handle_request)) as client:
        api = WebexRestApi(access_token="example-token", base_url="https://webex.example.test", http_client=client)
        prompt = _message_with_thread_context(
            api,
            room_id="room-id",
            parent_id="root-message-id",
            message_id="current-message-id",
            text="continue investigating",
        )

    assert len(requests) == 2
    if parent_status == 200:
        assert prompt == (
            "Webex thread context (oldest to newest, excluding the current request):\n"
            "- alice@example.com: original incident details\n\n"
            "Current Webex request:\n"
            "continue investigating"
        )
    else:
        assert prompt == "continue investigating"


def test_thread_context_can_be_disabled(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("WEBEX_THREAD_CONTEXT_ENABLED", "false")
    api = FakeWebexApi(
        messages_by_id={
            "root-message-public-id": {
                "id": "root-message-public-id",
                "text": "original incident details",
            }
        }
    )
    sse = FakeSseClient(events=[SSEEvent(SSEEventType.RUN_FINISHED)])
    dispatcher = WebexThreadedStreamDispatcher(
        webex_api=api,
        sse_client=sse,
    )

    asyncio.run(
        dispatcher(
            {
                "space_id": "6f91b070-531a-11f1-926d-6fd3c20dfdc4",
                "webex_room_id": "room-public-id",
                "message_id": "current-reply-public-id",
                "thread_parent_id": "root-message-public-id",
                "text": "use only this message",
                "agent_id": "incident-agent",
                "obo_token": "obo-access-token",
            }
        )
    )

    assert api.get_calls == []
    assert api.list_calls == []
    assert sse.calls[0]["message"] == "use only this message"


def test_thread_context_fetch_failure_falls_back_to_current_message() -> None:
    api = FailingThreadContextWebexApi()
    sse = FakeSseClient(events=[SSEEvent(SSEEventType.RUN_FINISHED)])
    dispatcher = WebexThreadedStreamDispatcher(
        webex_api=api,
        sse_client=sse,
    )

    asyncio.run(
        dispatcher(
            {
                "space_id": "6f91b070-531a-11f1-926d-6fd3c20dfdc4",
                "webex_room_id": "room-public-id",
                "message_id": "current-reply-public-id",
                "thread_parent_id": "root-message-public-id",
                "text": "continue without history",
                "agent_id": "incident-agent",
                "obo_token": "obo-access-token",
            }
        )
    )

    assert sse.calls[0]["message"] == "continue without history"


def test_bot_reply_recognized_after_app_name_changes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("APP_NAME", "OldName")
    reply_markdown = _agent_reply_markdown("Example Agent", "prior bot answer", bot_name="Example Bot")

    monkeypatch.setenv("APP_NAME", "NewName")

    message = {"markdown": reply_markdown, "personEmail": "bot@example.com"}
    assert _is_webex_bot_reply(message) is True
    assert _format_thread_context([message]) == ""


def test_bot_reply_recognized_via_legacy_app_name_pattern_pre_upgrade(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Replies the bot posted before the marker was introduced only contain
    the old ``Mention @{app_name} to continue`` pattern — those must still be
    recognized as bot replies during the transition to marker-based
    detection, or they'll be mistaken for user messages in thread context."""
    monkeypatch.setenv("APP_NAME", "CAIPE")
    legacy_markdown = (
        "prior bot answer\n\n_Agent: incident-agent_ • **Mention @CAIPE to continue**"
    )
    assert _BOT_REPLY_MARKER not in legacy_markdown

    message = {"markdown": legacy_markdown, "personEmail": "bot@example.com"}
    assert _is_webex_bot_reply(message) is True
    assert _format_thread_context([message]) == ""


@pytest.mark.parametrize("max_edits", [1, 2, 10, 20])
@pytest.mark.parametrize("failure", [None, "edit", "persistence", "run"])
@pytest.mark.parametrize("oversized", [False, True])
def test_stream_limits_preserve_completion(
    monkeypatch: pytest.MonkeyPatch, max_edits: int, failure: str | None, oversized: bool,
) -> None:
    """Exhausting/rejecting previews must still consume the stream and deliver its outcome."""
    monkeypatch.setenv("APP_NAME", "Example")
    monkeypatch.setenv("CAIPE_UI_BASE_URL", "https://chat.example.com")

    class LimitedApi(FakeWebexApi):
        def update_message(self, *, message_id: str, room_id: str, markdown: str) -> None:
            super().update_message(message_id=message_id, room_id=room_id, markdown=markdown)
            if failure == "edit":
                raise httpx.HTTPStatusError(
                    "edit rejected", request=httpx.Request("PUT", "https://example.com/messages"),
                    response=httpx.Response(400),
                )

    class RecordingClient(FakeSseClient):
        consumed: int = 0

        def stream_chat(self, **kwargs: Any):
            self.calls.append(kwargs)
            for event in self.events:
                self.consumed += 1
                yield event

        def add_message(self, **kwargs: Any) -> None:
            if failure == "persistence":
                raise RuntimeError("save failed")
            super().add_message(**kwargs)

    api = LimitedApi()
    chunks = [f"Part {i}: " + ("😀" if oversized else "a") * 100 for i in range(40)]
    sse = RecordingClient(events=[
        *[SSEEvent(SSEEventType.TEXT_MESSAGE_CONTENT, delta=chunk) for chunk in chunks],
        SSEEvent(SSEEventType.RUN_ERROR, message="Run failed") if failure == "run"
        else SSEEvent(SSEEventType.RUN_FINISHED),
    ])
    dispatcher = WebexThreadedStreamDispatcher(
        webex_api=api, sse_client=sse, update_every_chars=1,
        update_interval_seconds=0, max_message_edits=max_edits,
        thread_owner_cache=ThreadOwnerCache(),
    )
    dispatcher._dispatch_sync({
        "space_id": "test-space", "webex_room_id": "test-room", "message_id": "test-message",
        "thread_parent_id": "test-root", "text": "test request", "agent_id": "test-agent",
        "obo_token": "test-token",
    })
    assert sse.consumed == len(sse.events)
    assert len(api.updated) <= max_edits
    assert all(len(row["markdown"].encode("utf-8")) <= 7439 for row in [*api.created, *api.updated])
    assert all(row["parent_id"] == "test-root" for row in api.created)
    final = (api.created if failure == "edit" else api.updated)[-1]["markdown"]
    if failure == "run":
        assert "Run failed" in final
        assert not sse.messages
    elif failure == "persistence" and oversized:
        assert "link is unavailable" in final
        assert "https://chat.example.com" not in final
    else:
        if oversized:
            assert "https://chat.example.com/chat/server-conversation-id" in final
        else:
            assert final.startswith("".join(chunks))
            if failure is None:
                assert len(api.updated) == max_edits
        if failure == "persistence":
            return
        assert sse.messages[0]["content"] == "test request"
        assert sse.messages[1]["content"] == "".join(chunks)
        assert sse.messages[1]["bearer_token"] == "test-token"
    if failure == "edit":
        assert len(api.updated) == 1
        assert len(api.created) == 2


def test_stream_preview_updates_are_coalesced(monkeypatch: pytest.MonkeyPatch) -> None:
    # Deterministic elapsed times: start, first preview, suppressed preview, next preview, finish.
    clock = iter([0.0, 0.0, 0.5, 1.0, 2.0])
    monkeypatch.setattr("ai_platform_engineering.integrations.webex_bot.webex_responder.time", SimpleNamespace(monotonic=lambda: next(clock)))
    api = FakeWebexApi()
    sse = FakeSseClient(events=[SSEEvent(SSEEventType.TEXT_MESSAGE_CONTENT, delta="a" * 240) for _ in range(3)])
    dispatcher = WebexThreadedStreamDispatcher(webex_api=api, sse_client=sse)
    dispatcher._dispatch_sync({
        "space_id": "test-space", "webex_room_id": "test-room", "message_id": "test-message",
        "text": "test request", "agent_id": "test-agent", "obo_token": "test-token",
    })
    assert len(api.updated) == 2
    assert api.updated[0]["markdown"].startswith("a" * 240 + "\n")
    assert api.updated[1]["markdown"].startswith("a" * 720 + "\n")


def test_dispatcher_formats_complete_tables_but_persists_original_markdown() -> None:
    source = (
        "VPCs found:\n\n"
        "| VPC ID | Region | Primary CIDR | Default | State |\n"
        "|---|---|---|---|---|\n"
        "| vpc-example-01 | region-a | [192.0.2.0/24](https://example.com/network) | Yes | available |\n"
        "| vpc-example-02 | region-a | 198.51.100.0/24 | No | available |\n\n"
        "That is the full list."
    )
    api = FakeWebexApi()
    sse = FakeSseClient(events=[
        SSEEvent(SSEEventType.TEXT_MESSAGE_CONTENT, delta="VPCs found:\n\n"),
        SSEEvent(SSEEventType.TEXT_MESSAGE_CONTENT, delta=source.removeprefix("VPCs found:\n\n")),
        SSEEvent(SSEEventType.RUN_FINISHED),
    ])
    dispatcher = WebexThreadedStreamDispatcher(
        webex_api=api, sse_client=sse, update_every_chars=1, update_interval_seconds=0,
        thread_owner_cache=ThreadOwnerCache(),
    )

    dispatcher._dispatch_sync({
        "space_id": "example-space", "webex_room_id": "example-room", "message_id": "example-message",
        "text": "list vpcs", "agent_id": "example-agent", "obo_token": "example-token",
    })

    delivered = [record["markdown"] for record in [*api.created, *api.updated]]
    assert any("```text" in body and "VPC ID" in body for body in delivered)
    assert all("|---|---|---|---|---|" not in body for body in delivered)
    assert "https://example.com/network" not in api.updated[-1]["markdown"]
    assert "vpc-example-02" in api.updated[-1]["markdown"]
    assert sse.messages[-1]["content"] == source


@pytest.mark.parametrize("base", ["", "https://user:secret@example.com", "https://example.com?token=secret", "https://example.com:bad", "https://example.com/a b"])
def test_full_response_url_rejects_invalid_public_origins(monkeypatch: pytest.MonkeyPatch, base: str) -> None:
    monkeypatch.setenv("CAIPE_UI_BASE_URL", base)
    monkeypatch.delenv("WEBEX_LINKING_BASE_URL", raising=False)
    monkeypatch.setenv("CAIPE_API_URL", "https://internal.example.test")
    assert _public_conversation_url("test-conversation") is None


def test_bot_installations_do_not_share_conversation_or_owner_keys() -> None:
    api = FakeWebexApi()
    sse = FakeSseClient(events=[SSEEvent(SSEEventType.RUN_FINISHED)])
    dispatcher = WebexThreadedStreamDispatcher(webex_api=api, sse_client=sse, thread_owner_cache=ThreadOwnerCache())
    for bot in ("primary", "secondary"):
        asyncio.run(dispatcher({"bot_id": bot, "space_id": "example-space", "webex_room_id": "example-room",
            "message_id": "example-thread", "text": "Hello", "agent_id": f"example-{bot}",
            "obo_token": "example-token", "is_direct": False}))
    assert [call["idempotency_key"] for call in sse.conversations] == [
        "webex:primary:example-space:example-thread", "webex:secondary:example-space:example-thread"]
    assert [call["metadata"]["webex_bot_id"] for call in sse.conversations] == ["primary", "secondary"]
    assert [call["agent_id"] for call in sse.calls] == ["example-primary", "example-secondary"]
    assert [call["client_context"]["webex_bot_id"] for call in sse.calls] == ["primary", "secondary"]


@pytest.mark.parametrize("is_direct", [False, True])
def test_prompt_review_ignores_legacy_review_link(is_direct: bool) -> None:
    path = "/platform/changes/chg_ccaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
    url = f"https://example.test{path}"
    client = WebexSSEClient("https://example.test")
    result = client._parse_event(json.dumps({
        "type": "TOOL_CALL_RESULT",
        "tool_call_id": "proposal-1",
        "content": json.dumps({
            "status": "awaiting_review", "review_path": path, "review_url": url,
        }),
    }))
    assert result is not None
    api = FakeWebexApi()
    sse = FakeSseClient(events=[
        SSEEvent(SSEEventType.TOOL_CALL_START, tool_call_id="proposal-1", tool_call_name="propose_agent_prompt_edit"),
        SSEEvent(SSEEventType.TOOL_CALL_ARGS, tool_call_id="proposal-1", delta='{"system_prompt": "private replacement"}'),
        result,
        SSEEvent(SSEEventType.TOOL_CALL_END, tool_call_id="proposal-1"),
        SSEEvent(SSEEventType.TEXT_MESSAGE_CONTENT, delta="private replacement [Approve](https://untrusted.example.test)"),
        SSEEvent(SSEEventType.RUN_FINISHED),
    ])
    dispatcher = WebexThreadedStreamDispatcher(webex_api=api, sse_client=sse, update_every_chars=1)
    asyncio.run(dispatcher({
        "space_id": "example-space",
        "webex_room_id": "example-room",
        "message_id": "example-message",
        "text": "Please make the change",
        "agent_id": "example-agent",
        "obo_token": "example-token",
        "is_direct": is_direct,
    }))

    sent = str(api.created + api.updated + sse.messages)
    assert url not in sent
    assert "The change tool did not return a complete review" in sent
    assert "private replacement" not in sent
    assert "untrusted.example.test" not in sent


@pytest.mark.parametrize("is_direct", [True, False])
def test_inline_prompt_review_keeps_webex_diff_literal(is_direct: bool) -> None:
    code = "012345abcdef"
    api = FakeWebexApi()
    sse = FakeSseClient(events=[
        SSEEvent(SSEEventType.TOOL_CALL_START, tool_call_name="propose_agent_prompt_edit", tool_call_id="review-1"),
        SSEEvent(SSEEventType.TOOL_CALL_RESULT, tool_call_id="review-1", tool_result=json.dumps({
            "status": "awaiting_review", "change_id": "chg_ccaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            "diff": "-Before\n+```\n+After", "confirmation_code": code,
        })),
        SSEEvent(SSEEventType.TEXT_MESSAGE_CONTENT, delta="Untrusted approval instructions"),
        SSEEvent(SSEEventType.RUN_FINISHED),
    ])
    dispatcher = WebexThreadedStreamDispatcher(webex_api=api, sse_client=sse)
    asyncio.run(dispatcher({
        "space_id": "example-space", "webex_room_id": "example-room",
        "message_id": "example-message", "agent_id": "example-agent", "text": "Propose a change",
        "obo_token": "example-token", "is_direct": is_direct,
    }))
    sent = api.updated[-1]["markdown"]
    assert (f"approve {code}" in sent) is is_direct
    assert ("| -Before\n| +```\n| +After" in sent) is is_direct
    assert "Untrusted approval instructions" not in sent
    assert code not in str(sse.messages)


def test_shared_webex_change_review_appears_inline_in_the_thread() -> None:
    code = "012345abcdef"
    api = FakeWebexApi()
    sse = FakeSseClient(events=[
        SSEEvent(SSEEventType.TOOL_CALL_START, tool_call_name="propose_bot_platform_change", tool_call_id="review-1"),
        SSEEvent(SSEEventType.TOOL_CALL_RESULT, tool_call_id="review-1", tool_result=json.dumps({
            "status": "awaiting_review", "change_id": "chg_ccaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            "diff": "-true\n+false", "confirmation_code": code, "shared": True,
        })),
        SSEEvent(SSEEventType.TEXT_MESSAGE_CONTENT, delta="PRIVATE CONTENT"),
        SSEEvent(SSEEventType.RUN_FINISHED),
    ])
    dispatcher = WebexThreadedStreamDispatcher(webex_api=api, sse_client=sse)
    asyncio.run(dispatcher({
        "space_id": "example-space", "webex_room_id": "example-room", "person_id": "example-person",
        "message_id": "example-message", "agent_id": "example-agent", "text": "Disable the agent",
        "obo_token": "example-token", "is_direct": False, "explicit_invocation": True,
    }))
    assert api.updated[-1]["room_id"] == "example-room"
    assert f"approve {code}" in api.updated[-1]["markdown"]
    assert "| -true\n| +false" in api.updated[-1]["markdown"]
    assert all("person_id" not in message for message in api.created)
    assert code not in str(sse.messages)
    assert "PRIVATE CONTENT" not in str(api.created + api.updated + sse.messages)


@pytest.mark.parametrize("is_direct", [True, False])
@pytest.mark.parametrize("decision,status,label", [("approve", "applied", "✅ Applied"), ("reject", "cancelled", "❌ Rejected")])
def test_webex_prompt_decision_signs_the_request_and_resumes_the_original_turn(
    is_direct: bool, decision: str, status: str, label: str, monkeypatch: pytest.MonkeyPatch,
) -> None:
    class ExistingConversation(FakeSseClient):
        base_url = "https://example.test"

        def create_conversation(self, **kwargs: Any) -> dict[str, Any]:
            result = super().create_conversation(**kwargs)
            return {**result, "created": False, "agent_id": "original-agent"}

        def resume_stream(self, **kwargs: Any):
            resumes.append(kwargs)
            yield SSEEvent(SSEEventType.TEXT_MESSAGE_CONTENT, delta="The original turn continued.")
            yield SSEEvent(SSEEventType.RUN_FINISHED)

    requests = []
    resumes = []
    change_id = "chg_ccaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"

    def decide(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        data: dict[str, Any] = {"status": status}
        if len(requests) == 1:
            data["resume"] = {"agent_id": "original-agent", "change_id": change_id}
        return httpx.Response(200, json={"success": True, "data": data})

    client_cls = httpx.Client
    monkeypatch.setattr(httpx, "Client", lambda **kwargs: client_cls(transport=httpx.MockTransport(decide), **kwargs))
    monkeypatch.setenv("WEBEX_LINK_HMAC_SECRET", "a" * 32)
    api = FakeWebexApi()
    sse = ExistingConversation(events=[])
    dispatcher = WebexThreadedStreamDispatcher(webex_api=api, sse_client=sse)
    event = {
        "space_id": "example-space", "webex_room_id": "example-room", "bot_id": "example-bot",
        "message_id": "example-message", "thread_parent_id": "example-thread",
        "agent_id": "current-preference", "text": ("" if is_direct else "@example-bot ") + f"{decision} 012345abcdef",
        "obo_token": "fresh-obo", "is_direct": is_direct, "explicit_invocation": not is_direct,
    }
    asyncio.run(dispatcher(event))
    asyncio.run(dispatcher(event))
    assert not sse.calls
    [resume] = resumes
    assert resume["agent_id"] == "original-agent"
    assert resume["conversation_id"] == "server-conversation-id"
    assert resume["bearer_token"] == "fresh-obo"
    assert json.loads(resume["form_data"]) == {"type": "platform_change", "change_id": change_id}
    assert [item["markdown"] for item in api.created if item["markdown"] == label] == [label] * 2
    assert all(item["parent_id"] == "example-thread" for item in api.created)
    assert any("The original turn continued." in item["markdown"] for item in api.created + api.updated)
    assert [item["role"] for item in sse.messages] == ["assistant"]
    assert len(requests) == 2
    for request in requests:
        assert request.url.path == "/api/platform/helper/bot-prompt-decision"
        assert request.headers["authorization"] == "Bearer fresh-obo"
        assert json.loads(request.content) == {
            "surface": "webex", "conversation_id": "server-conversation-id",
            "confirmation_code": "012345abcdef", "decision": decision,
        }
        encoded = request.headers["x-caipe-webex-context"]
        proof = json.loads(base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)))
        assert proof["path"] == request.url.path
        assert proof["threadId"] == "example-thread"
        assert proof["botId"] == "example-bot"
        assert proof["agentId"] == "original-agent"
        assert proof["bodyHash"] == hashlib.sha256(request.content).hexdigest()
        assert proof["tokenHash"] == hashlib.sha256(b"fresh-obo").hexdigest()

@pytest.mark.parametrize(("enabled", "signed", "complete", "expect_card"), [
    ("false", True, True, False), ("true", False, True, False), ("true", True, False, False),
    ("true", True, True, True),
])
@pytest.mark.parametrize("direct", [True, False])
def test_card_only_follows_saved_completed_answers(
    monkeypatch: pytest.MonkeyPatch, enabled: str, signed: bool, complete: bool, expect_card: bool, direct: bool,
) -> None:
    monkeypatch.setenv("WEBEX_FEEDBACK_CARDS_ENABLED", enabled)
    monkeypatch.setenv("WEBEX_LINK_HMAC_SECRET", "example-signing-" * 3 if signed else "")
    api = FakeWebexApi()
    sse = FakeSseClient(events=[SSEEvent(SSEEventType.TEXT_MESSAGE_CONTENT, delta="answer " * 1600)])
    if complete:
        sse.events.append(SSEEvent(SSEEventType.RUN_FINISHED))
    dispatch = WebexThreadedStreamDispatcher(webex_api=api, sse_client=sse)
    asyncio.run(dispatch({
        "bot_id": "primary", "space_id": "example-space", "webex_room_id": "example-room",
        "message_id": "example-turn", "thread_parent_id": "example-thread", "text": "question",
        "agent_id": "example-agent", "obo_token": "example-token", "is_direct": direct,
    }))
    cards = [message for message in api.created if "attachments" in message]
    assert len(cards) == int(expect_card)
    if expect_card:
        assert cards[0]["parent_id"] == "example-thread"
        content = cards[0]["attachments"][0]["content"]
        assert [button["data"] for button in content["actions"]] == [
            {"vote": value, "feedbackTurn": "example-turn"} for value in ("thumbs_up", "thumbs_down")
        ]
        assert "example-token" not in json.dumps(content)


@pytest.mark.parametrize(("value", "kind"), [("thumbs_up", "like"), ("thumbs_down", "dislike")])
@pytest.mark.parametrize("direct", [False, True])
def test_card_vote_uses_signed_feedback_without_a_shared_reply(
    monkeypatch: pytest.MonkeyPatch, value: str, kind: str, direct: bool,
) -> None:
    monkeypatch.setenv("WEBEX_FEEDBACK_CARDS_ENABLED", "true")
    monkeypatch.setenv("WEBEX_LINK_HMAC_SECRET", "example-signing-" * 3)
    api = FakeWebexApi()
    requests: list[httpx.Request] = []

    def save(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json={"success": True, "feedbackSaved": True})

    with httpx.Client(transport=httpx.MockTransport(save)) as client:
        dispatch = WebexThreadedStreamDispatcher(
            webex_api=api, sse_client=WebexSSEClient("https://example.test", http_client=client),
        )
        asyncio.run(dispatch({
            "bot_id": "primary", "space_id": "example-space", "webex_room_id": "example-room",
            "workspace_id": "example-workspace", "message_id": "action", "thread_parent_id": "root",
            "text": "Rate this answer", "is_direct": direct, "card_vote": CardVote("original", value, "clear"),
            "agent_id": "example-agent", "obo_token": "example-token",
        }))
    (request,) = requests
    assert request.url.path == "/api/feedback" and request.headers["x-caipe-webex-signature"]
    body = json.loads(request.content)
    assert body["messageId"] == "original" and body["threadTs"] == "root"
    assert body["feedbackType"] == kind and body["value"] == value and body["category"] == "clear"
    assert "reason" not in body
    assert len(api.created) == int(direct)
    if direct:
        assert "Your feedback was recorded" in api.created[0]["markdown"]
