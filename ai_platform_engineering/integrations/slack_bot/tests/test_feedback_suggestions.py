# Copyright 2026 CAIPE Contributors
# SPDX-License-Identifier: Apache-2.0
"""Slack correction capture and service-account channel guidance."""

from unittest.mock import MagicMock, call

import pytest

from ai_platform_engineering.integrations.slack_bot.utils.config_models import ChannelConfig, ExecutionIdentity, UsersConfig
from ai_platform_engineering.integrations.slack_bot.utils.slack_agent_routes import DatabaseAgentBinding

from .handler_test_utils import load_handler_module

THREAD_TS = "1700000000.000001"
REPLY_TS = "1700000000.000010"
CORRECTION_TS = "1700000000.000020"


@pytest.mark.parametrize(
    ("saved", "queued", "response"),
    [
        (True, True, "Feedback sent. CAIPE will use your correction to draft a suggestion for the agent owner."),
        (True, False, "Your feedback was recorded."),
        (False, False, "I couldn't save your feedback. Please try again."),
    ],
)
def test_modal_correction_uses_responder_identity(monkeypatch, saved: bool, queued: bool, response: str) -> None:
    actions = load_handler_module("actions")
    client = MagicMock()
    monkeypatch.setattr(actions, "feedback_suggestion_workspace", lambda *_: "example-workspace")
    lookup = MagicMock()
    monkeypatch.setattr(actions, "_resolve_conversation_id", lookup)
    submit = MagicMock(return_value=actions.FeedbackResult(saved=saved, suggestion_queued=queued))
    monkeypatch.setattr(actions, "submit_feedback_score", submit)
    call_ai = MagicMock()
    monkeypatch.setattr(actions, "_call_ai", call_ai)

    actions.handle_feedback_modal_submission(
        ack=MagicMock(), body={"user": {"id": "URESPONDER"}, "team": {"id": "TEXAMPLE"}},
        client=client, view={
            "private_metadata": f"CEXAMPLE|{THREAD_TS}|{REPLY_TS}|example-agent|wrong_answer",
            "state": {"values": {"correction_input": {"correction_text": {"value": " Use the default region. "}}}},
        },
    )

    lookup.assert_not_called()
    call_ai.assert_not_called()
    params = submit.call_args.kwargs
    assert params["workspace_id"] == "example-workspace"
    assert params["agent_id"] == "example-agent"
    assert params["user_id"] == "URESPONDER"
    assert params["message_ts"] == REPLY_TS
    assert params["comment"] == "Use the default region."
    client.chat_postEphemeral.assert_called_once_with(
        channel="CEXAMPLE", user="URESPONDER", thread_ts=THREAD_TS, text=response,
    )


@pytest.mark.parametrize("workspace_id", ["example-workspace", None])
def test_correction_only_thumbs_down_cannot_open_a_conversation(monkeypatch, workspace_id: str | None) -> None:
    actions = load_handler_module("actions")
    client = MagicMock()
    monkeypatch.setattr(actions, "feedback_suggestion_workspace", lambda *_: workspace_id)
    lookup = MagicMock()
    monkeypatch.setattr(actions, "_resolve_conversation_id", lookup)
    submit = MagicMock(return_value=actions.FeedbackResult(saved=True))
    monkeypatch.setattr(actions, "submit_feedback_score", submit)
    monkeypatch.setattr(actions, "_resolve_escalation", lambda *_a, **_k: None)

    actions.handle_caipe_feedback(
        ack=MagicMock(), client=client, context={"slack_feedback_only": True},
        body={
            "user": {"id": "URESPONDER"}, "channel": {"id": "CEXAMPLE"},
            "message": {"ts": REPLY_TS, "thread_ts": THREAD_TS},
            "actions": [{"value": f"negative|{THREAD_TS}|example-agent"}],
        },
    )

    lookup.assert_not_called()
    assert submit.call_args.kwargs["conversation_id"] is None
    assert submit.call_args.kwargs.get("workspace_id") == workspace_id
    client.chat_postEphemeral.assert_called_once()


def test_enabled_feedback_modal_discloses_suggestion_drafting(monkeypatch) -> None:
    actions = load_handler_module("actions")
    client = MagicMock()
    monkeypatch.setattr(actions, "feedback_suggestion_workspace", lambda *_: "example-workspace")

    actions.handle_feedback_wrong_answer(
        ack=MagicMock(), client=client, body={
            "trigger_id": "example-trigger",
            "actions": [{"value": f"CEXAMPLE|{THREAD_TS}|{REPLY_TS}|example-agent"}],
        },
    )

    blocks = client.views_open.call_args.kwargs["view"]["blocks"]
    assert "agent owner for review" in blocks[0]["text"]["text"]
    assert [block["block_id"] for block in blocks if block["type"] == "input"] == ["correction_input", "regen_input"]


def _bot_reply(user: str, ts: str, agent: str) -> dict:
    return {
        "user": user, "ts": ts, "thread_ts": THREAD_TS,
        "blocks": [{
            "type": "context_actions",
            "elements": [{
                "type": "feedback_buttons", "action_id": "caipe_feedback",
                "negative_button": {"value": f"negative|{THREAD_TS}|{agent}"},
            }],
        }],
    }


@pytest.mark.parametrize("complete", [True, False])
def test_thread_correction_targets_own_prior_reply(monkeypatch, complete: bool) -> None:
    routing = load_handler_module("channel_routing")
    monkeypatch.setattr(routing, "_configured_or_route_backed_channel", lambda _: object())
    monkeypatch.setattr(routing, "feedback_suggestion_workspace", lambda *_: "example-workspace")
    submit = MagicMock()
    monkeypatch.setattr(routing, "submit_feedback_score", submit)
    dispatch = MagicMock()
    monkeypatch.setattr(routing, "_call_ai", dispatch)
    client = MagicMock()
    client.auth_test.return_value = {"user_id": "UEXAMPLEBOT"}
    client.conversations_replies.return_value = {
        "messages": [
            _bot_reply("UEXAMPLEBOT", REPLY_TS, "example-agent"),
            _bot_reply("UOTHERBOT", "1700000000.000015", "other-agent"),
            _bot_reply("UEXAMPLEBOT", "1700000000.000030", "later-agent"),
        ],
        "has_more": not complete,
    }
    event = {
        "channel": "CEXAMPLE", "team": "TEXAMPLE", "user": "URESPONDER",
        "ts": CORRECTION_TS, "thread_ts": THREAD_TS, "text": "<@UEXAMPLEBOT> correction: Use the default region.",
    }

    routing.handle_message_events({"event": event}, MagicMock(), client)
    submit.assert_not_called()
    routing.handle_mention(event, MagicMock(), client)

    dispatch.assert_not_called()
    client.chat_postEphemeral.assert_called_once()
    if not complete:
        submit.assert_not_called()
        return
    params = submit.call_args.kwargs
    assert params["agent_id"] == "example-agent"
    assert params["user_id"] == "URESPONDER"
    assert params["message_ts"] == REPLY_TS
    assert params["feedback_value"] == "thread_correction"
    assert params["comment"] == "Use the default region."


@pytest.mark.parametrize("second_page_fails", [False, True])
def test_correction_target_requires_complete_paginated_history(second_page_fails: bool) -> None:
    routing = load_handler_module("channel_routing")
    client = MagicMock()
    cursor = "example-next-page"
    latest_reply_ts = "1700000000.000012"
    client.conversations_replies.side_effect = [
        {
            "messages": [_bot_reply("UEXAMPLEBOT", REPLY_TS, "earlier-agent")],
            "has_more": True,
            "response_metadata": {"next_cursor": cursor},
        },
        OSError("History unavailable") if second_page_fails else {
            "messages": [
                _bot_reply("UEXAMPLEBOT", latest_reply_ts, "latest-agent"),
                _bot_reply("UOTHERBOT", "1700000000.000015", "other-agent"),
                _bot_reply("UEXAMPLEBOT", CORRECTION_TS, "too-late-agent"),
            ],
        },
    ]

    target = routing._thread_correction_target(client, "CEXAMPLE", THREAD_TS, CORRECTION_TS, "UEXAMPLEBOT", None)

    assert target == (None if second_page_fails else (latest_reply_ts, "latest-agent"))
    params = {"channel": "CEXAMPLE", "ts": THREAD_TS, "latest": CORRECTION_TS, "limit": 100}
    assert client.conversations_replies.call_args_list == [call(**params), call(**params, cursor=cursor)]


@pytest.mark.parametrize("channel_id", ["CEXAMPLE", "DEXAMPLE"])
def test_dispatch_carries_owner_guidance_only_on_channels(monkeypatch, channel_id: str) -> None:
    conversation = load_handler_module("conversation")
    stream = MagicMock()
    monkeypatch.setattr(conversation.ai, "stream_response", stream)

    conversation._call_ai(
        client=MagicMock(), channel_id=channel_id, thread_ts=THREAD_TS, message_text="Show the status.",
        user_id="URESPONDER", team_id="TEXAMPLE", agent_id="example-agent", conversation_id="example-conversation",
        client_context={"source": "slack"}, channel_instructions="Use the <default> region.",
    )

    params = stream.call_args.kwargs
    if channel_id.startswith("C"):
        assert params["client_context"]["channel_instructions"] == "Use the <default> region."
        assert "<channel_guidance>Use the &lt;default&gt; region.</channel_guidance>" in params["message_text"]
    else:
        assert params["client_context"] == {"source": "slack"}
        assert params["message_text"] == "Show the status."


@pytest.mark.parametrize("owner_source", ["cache", "config", "database", "missing_route", "lookup_error"])
def test_follow_up_mention_uses_thread_owners_identity_and_guidance(
    monkeypatch: pytest.MonkeyPatch, owner_source: str,
) -> None:
    routing = load_handler_module("channel_routing", rbac_enabled=True)
    monkeypatch.delenv("SLACK_WORKSPACE_ALIAS", raising=False)

    owner = DatabaseAgentBinding(
        agent_id="message-agent",
        users=UsersConfig(enabled=True, listen="message"),
        execution_identity=ExecutionIdentity(mode="service_account", service_account_sub="message-owner"),
        channel_instructions="Use the default region.",
    )
    mention_route = DatabaseAgentBinding(
        agent_id="mention-agent",
        users=UsersConfig(enabled=True, listen="mention"),
        execution_identity=ExecutionIdentity(mode="service_account", service_account_sub="mention-owner"),
    )
    client = MagicMock()
    client.auth_test.return_value = {"user_id": "UEXAMPLEBOT"}
    route_resolver = MagicMock()
    route_resolver.thread_owner_for.return_value = owner.agent_id
    routing.sse_client.get_slack_thread_agent.return_value = owner.agent_id
    if owner_source == "lookup_error":
        route_resolver.thread_owner_for.side_effect = routing.SlackThreadRouteError("Thread unavailable")
    channel_config = ChannelConfig(name="example-channel", agents=[owner, mention_route] if owner_source == "config" else [])
    monkeypatch.setattr(routing, "_configured_or_route_backed_channel", lambda _: channel_config)
    monkeypatch.setattr(routing, "get_slack_agent_route_resolver", lambda: route_resolver)
    monkeypatch.setattr(routing, "slack_agent_route_mode", lambda: "config" if owner_source == "config" else "db_only")
    monkeypatch.setattr(routing, "_slack_agent_channel_grant_check", lambda *_: None)
    monkeypatch.setattr(routing.utils, "verify_thread_exists", lambda *_: True)
    monkeypatch.setattr(routing.utils, "get_message_author_info", lambda *_: ("Example User", "example@example.com"))
    monkeypatch.setattr(routing.slack_context, "build_delta_context", lambda *_args, **_kwargs: "Show status.")
    monkeypatch.setattr(routing.utils, "get_channel_context", lambda *_: {})
    context = {"slack_team_id": "TEXAMPLE", "obo_token": "example-user-token"}
    event = {
        "channel": "CEXAMPLE", "user": "URESPONDER", "ts": CORRECTION_TS,
        "thread_ts": THREAD_TS, "text": "<@UEXAMPLEBOT> Show status.",
    }
    if owner_source == "cache":
        routing.session_manager.set_thread_owner(routing._thread_owner_key("TEXAMPLE", "CEXAMPLE", THREAD_TS), owner.agent_id)
    if owner_source != "missing_route":
        route_resolver.match_routes.side_effect = lambda **kwargs: [owner, mention_route] if kwargs["listen"] is None else [mention_route]
    else:
        route_resolver.match_routes.return_value = [mention_route]

    routing.sse_client.create_conversation.return_value = {
        "created": False, "conversation_id": "example-conversation", "agent_id": owner.agent_id,
        "metadata": {"channel_id": "CEXAMPLE", "workspace_id": "TEXAMPLE", "thread_ts": THREAD_TS},
    }
    execution = MagicMock(return_value=True)
    monkeypatch.setattr(routing, "apply_execution_identity", execution)
    dispatch = MagicMock()
    monkeypatch.setattr(routing, "_call_ai", dispatch)

    routing.handle_mention(event, MagicMock(), client, context=context)

    if owner_source in {"cache", "config"}:
        route_resolver.thread_owner_for.assert_not_called()
    else:
        route_resolver.thread_owner_for.assert_called_once_with(workspace_id="TEXAMPLE", channel_id="CEXAMPLE", thread_ts=THREAD_TS)
    if owner_source in {"missing_route", "lookup_error"}:
        execution.assert_not_called()
        dispatch.assert_not_called()
        routing.sse_client.create_conversation.assert_not_called()
        return
    if owner_source == "config":
        routing.sse_client.get_slack_thread_agent.assert_called_once_with("CEXAMPLE", THREAD_TS)
        route_resolver.match_routes.assert_not_called()
    execution.assert_called_once()
    assert execution.call_args.kwargs["sa_sub"] == "message-owner"
    assert routing.sse_client.create_conversation.call_args.kwargs["agent_id"] == "message-agent"
    assert dispatch.call_args.kwargs["agent_id"] == "message-agent"
    assert dispatch.call_args.kwargs["channel_instructions"] == "Use the default region."
