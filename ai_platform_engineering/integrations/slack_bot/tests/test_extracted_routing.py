# Copyright 2025 CAIPE Contributors
# SPDX-License-Identifier: Apache-2.0
"""Direct characterization tests for personal and conversation routing."""

import json
from importlib import import_module
from unittest.mock import MagicMock

import pytest

from ai_platform_engineering.integrations.slack_bot.utils.prompt_proposal import PlatformReviewResume, PromptDecision

from .handler_test_utils import load_handler_module


def test_empty_direct_message_keeps_user_visible_prompt(monkeypatch) -> None:
  module = load_handler_module("personal_routing")
  say = MagicMock()
  client = MagicMock()
  event = {
    "channel": "D123",
    "user": "U123",
    "ts": "1700000000.000100",
    "text": "",
  }

  monkeypatch.setattr(module, "_bind_obo_for_handler", lambda _context: None)
  monkeypatch.setattr(module.utils, "verify_thread_exists", lambda *_args: True)
  monkeypatch.setattr(
    module.utils,
    "get_message_author_info",
    lambda *_args: ("Test User", "test-user@example.com"),
  )

  module.handle_dm_message(event, say, client, context={})

  say.assert_called_once_with(
    text="Please include a question or message!",
    thread_ts="1700000000.000100",
  )
  module.sse_client.create_conversation.assert_not_called()


def test_conversation_invocation_selects_stream_for_human_user(monkeypatch) -> None:
  module = load_handler_module("conversation")
  stream_response = MagicMock(return_value=[{"type": "context"}])
  invoke_response = MagicMock()
  monkeypatch.setattr(module.ai, "stream_response", stream_response)
  monkeypatch.setattr(module.ai, "invoke_response", invoke_response)

  result = module._call_ai(
    client=MagicMock(),
    channel_id="C123",
    thread_ts="1700000000.000100",
    message_text="example question",
    user_id="U123",
    team_id="T123",
    agent_id="example-agent",
    conversation_id="example-conversation",
  )

  assert result == [{"type": "context"}]
  stream_response.assert_called_once()
  invoke_response.assert_not_called()


@pytest.mark.parametrize("linked, same_room, already_exists", [
  (True, True, True),
  (False, True, True),
  (True, False, True),
  (True, True, False),
])
def test_prompt_decision_bypasses_model_and_uses_existing_linked_dm(
  monkeypatch: pytest.MonkeyPatch, linked: bool, same_room: bool, already_exists: bool,
) -> None:
  module = load_handler_module("personal_routing", rbac_enabled=True)
  say, client = MagicMock(), MagicMock()
  decision = MagicMock(return_value=PromptDecision("Prompt change applied.", "applied"))
  call_ai = MagicMock()
  parent = "1700000000.000100"
  event = {
    "channel": "D123", "channel_type": "im", "thread_ts": parent,
    "user": "U123", "ts": "1700000000.000200", "text": "approve 012345abcdef",
  }
  context = {"obo_token": "example-token", "slack_workspace_id": "T123"}
  if linked:
    context["keycloak_user_id"] = "example-linked-user"
  else:
    context["unlinked_fallback"] = True
  module.sse_client.base_url = "https://example.test"
  module.sse_client.create_conversation.return_value = {
    "conversation_id": "example-conversation", "created": not already_exists,
    "metadata": {"channel_id": "D123" if same_room else "D456", "thread_ts": parent},
  }
  monkeypatch.setattr(module, "_bind_obo_for_handler", lambda _context: None)
  monkeypatch.setattr(module, "_resolve_dm_agent_for_message", MagicMock(return_value=MagicMock(
    agent_id="example-agent", source="default", notices=[],
  )))
  monkeypatch.setattr(module.utils, "verify_thread_exists", lambda *_args: True)
  monkeypatch.setattr(module.utils, "get_message_author_info", lambda *_args: ("Test User", "test-user@example.com"))
  monkeypatch.setattr(module, "_call_ai", call_ai)
  monkeypatch.setattr(module, "submit_prompt_decision", decision)

  module.handle_dm_message(event, say, client, context=context)

  call_ai.assert_not_called()
  if linked and same_room and already_exists:
    decision.assert_called_once_with(
      base_url="https://example.test", surface="slack", conversation_id="example-conversation",
      bearer="example-token", command=("approve", "012345abcdef"),
    )
    say.assert_called_once_with(text="Prompt change applied.", thread_ts=parent)
  else:
    decision.assert_not_called()


@pytest.mark.parametrize(
  ("lookup_error", "message"),
  [
    (None, "Link your Slack account to Example to decide this change."),
    (RuntimeError("Example verification failure"), "Example could not verify your linked Slack account."),
  ],
)
def test_slack_review_button_uses_configured_brand_when_account_needs_linking(
  monkeypatch: pytest.MonkeyPatch, lookup_error: Exception | None, message: str,
) -> None:
  module = load_handler_module("actions", rbac_enabled=True)
  action_id = next(action_id for action_id, decision in module.SLACK_REVIEW_ACTIONS.items() if decision == "approve")
  block_id = f"{module.SLACK_REVIEW_BLOCK_PREFIX}chg_ccaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
  thread = "1700000000.000100"
  body = {
    "type": "block_actions",
    "user": {"id": "U123"},
    "container": {"channel_id": "C123", "message_ts": "1700000001.000200"},
    "message": {"thread_ts": thread, "blocks": [{"type": "actions", "block_id": block_id}]},
    "actions": [{"block_id": block_id, "action_id": action_id, "value": f"example-chat|{thread}|012345abcdef"}],
  }
  monkeypatch.setattr(module, "linked_review_bearer", MagicMock(return_value=None, side_effect=lookup_error))
  respond = MagicMock()

  module.handle_platform_review_action(MagicMock(), body, MagicMock(), {}, respond)

  respond.assert_called_once_with(text=message, response_type="ephemeral", replace_original=False)


@pytest.mark.parametrize("decision,status,label", [("approve", "applied", "✅ Applied"), ("reject", "cancelled", "❌ Rejected")])
def test_slack_review_buttons_update_the_original_message_and_resume_the_turn(monkeypatch, decision, status, label) -> None:
  module = load_handler_module("actions", rbac_enabled=True)
  ack, client, respond = MagicMock(), MagicMock(), MagicMock()
  code = "012345abcdef"
  change_id = "chg_ccaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
  block_id = f"caipe_platform_review:{change_id}"
  thread, message_ts = "1700000000.000100", "1700000001.000200"
  diff = {"type": "rich_text", "elements": [{"type": "rich_text_preformatted", "elements": [{"type": "text", "text": "+Example"}]}]}
  body = {
    "type": "block_actions", "user": {"id": "U123"}, "team": {"id": "T123"},
    "container": {"channel_id": "C123", "message_ts": message_ts},
    "message": {"ts": message_ts, "thread_ts": thread, "blocks": [diff, {"type": "actions", "block_id": block_id}]},
    "actions": [{"block_id": block_id, "action_id": f"caipe_platform_{decision}", "value": f"example-chat|{thread}|{code}"}],
  }

  def linked_bearer(_body, user_id, _context):
    ack.assert_called_once_with()
    assert user_id == "U123"
    return "linked-clicker-token"

  module.sse_client.base_url = "https://example.test"
  monkeypatch.setattr(module, "linked_review_bearer", linked_bearer)
  resume = PlatformReviewResume(agent_id="example-agent", change_id=change_id)
  submit = MagicMock(return_value=PromptDecision("Decision recorded.", status, resume))
  monkeypatch.setattr(module, "submit_prompt_decision", submit)
  stream = MagicMock(return_value=[])
  monkeypatch.setattr(import_module("conversation").ai, "stream_response", stream)
  module.handle_platform_review_action(ack, body, client, {}, respond)

  submit.assert_called_once_with(base_url="https://example.test", surface="slack", conversation_id="example-chat",
    bearer="linked-clicker-token", command=(decision, code), slack_thread=("C123", thread))
  client.chat_update.assert_called_once_with(channel="C123", ts=message_ts, text="Decision recorded.",
    blocks=[diff, {"type": "context", "block_id": f"{block_id}:outcome",
      "elements": [{"type": "plain_text", "text": label, "emoji": True}]}])
  respond.assert_not_called()
  stream.assert_called_once()
  continuation = stream.call_args.kwargs
  assert continuation["is_resume"] is True
  assert continuation["conversation_id"] == "example-chat"
  assert continuation["agent_id"] == "example-agent"
  assert continuation["thread_ts"] == thread
  assert continuation["channel_id"] == "C123"
  assert continuation["team_id"] == "T123"
  assert continuation["message_text"] == ""
  assert continuation["resume_bearer"] == "linked-clicker-token"
  assert json.loads(continuation["resume_form_data"]) == {"type": "platform_change", "change_id": change_id}

  submit.reset_mock()
  client.reset_mock()
  body["message"]["thread_ts"] = "1700000002.000100"
  module.handle_platform_review_action(ack, body, client, {}, respond)
  submit.assert_not_called()
  client.chat_update.assert_not_called()
  respond.assert_called_once_with(text="This button belongs to a different review thread.", response_type="ephemeral", replace_original=False)


def test_conversation_invocation_selects_invoke_for_bot_user(monkeypatch) -> None:
  module = load_handler_module("conversation")
  stream_response = MagicMock()
  invoke_response = MagicMock(return_value=[{"type": "context"}])
  monkeypatch.setattr(module.ai, "stream_response", stream_response)
  monkeypatch.setattr(module.ai, "invoke_response", invoke_response)

  result = module._call_ai(
    client=MagicMock(),
    channel_id="C123",
    thread_ts="1700000000.000100",
    message_text="example event",
    user_id="B123",
    team_id="T123",
    agent_id="example-agent",
    conversation_id="example-conversation",
  )

  assert result == [{"type": "context"}]
  invoke_response.assert_called_once()
  stream_response.assert_not_called()
