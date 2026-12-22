"""Tests for handle_mention's bot/workflow @mention identity resolution.

A Slack Workflow Builder step that @mentions the bot delivers an app_mention
event with `bot_id` set and no `user`. Ephemeral messages can never reach a
bot/workflow (Slack requires a human `user`), so denial paths must silently
drop for bot senders instead of calling chat_postEphemeral with a None user.
Human-sender paths must be unaffected (regression coverage).
"""

from __future__ import annotations

import pathlib
import sys
from importlib import import_module
from unittest.mock import AsyncMock, MagicMock

import pytest

_APP_DIR = pathlib.Path(__file__).resolve().parents[1]
if str(_APP_DIR) not in sys.path:
    sys.path.insert(0, str(_APP_DIR))

from .handler_test_utils import load_handler_module  # noqa: E402
from ..utils.config_models import AgentBinding, ChannelConfig, ExecutionIdentity, UsersConfig  # noqa: E402
from ..utils.obo_exchange import OboToken  # noqa: E402
from ..utils.prompt_proposal import PlatformReviewResume, PromptDecision  # noqa: E402
from ..utils.slack_rebac import SlackChannelRebacDecision, SlackChannelRebacEvaluator  # noqa: E402

class _Client:
    token = "test-slack-token"

    def __init__(self) -> None:
        self.ephemeral_posts: list[dict[str, object]] = []
        self.channel_posts: list[dict[str, object]] = []

    def auth_test(self) -> dict[str, str]:
        # CAIPE's own bot user id — deliberately distinct from any sender
        # bot's resolved user id so a variable-shadowing regression is
        # caught: the sender's resolved id must never be replaced by this.
        return {"user_id": "UOWNBOT"}

    def users_info(self, **_kwargs: object) -> dict[str, object]:
        return {"user": {"real_name": "Human User", "profile": {"email": "human@example.com"}}}

    def chat_postEphemeral(self, **kwargs: object) -> None:
        self.ephemeral_posts.append(kwargs)

    def chat_postMessage(self, **kwargs: object) -> None:
        self.channel_posts.append(kwargs)


def _load_slack_app(monkeypatch: pytest.MonkeyPatch, *, rbac_enabled: bool = False):
    monkeypatch.syspath_prepend(str(_APP_DIR))
    app_module = load_handler_module("channel_routing", rbac_enabled=rbac_enabled)

    # Isolate handle_mention from network-backed collaborators that aren't
    # under test here — the default agent lookup and thread-deletion check.
    monkeypatch.setattr(app_module, "resolve_default_agent_id", lambda _default: "default-agent")
    monkeypatch.setattr(app_module.utils, "verify_thread_exists", lambda *_a, **_k: True)
    return app_module


def _bot_mention_event(text: str = "run the workflow") -> dict[str, object]:
    return {
        "type": "app_mention",
        "channel": "C123",
        "bot_id": "BWORKFLOW1",
        "ts": "1700000000.000100",
        "text": text,
    }


def _human_mention_event(text: str = "help me") -> dict[str, object]:
    return {
        "type": "app_mention",
        "channel": "C123",
        "user": "U555",
        "ts": "1700000000.000200",
        "text": text,
    }


@pytest.mark.parametrize(
    ("route_identity", "expected_token"),
    [
        (ExecutionIdentity(), "test-user-obo"),
        (
            ExecutionIdentity(mode="service_account", service_account_sub="example-service"),
            "test-service-obo",
        ),
    ],
    ids=["linked-user", "service-account-route"],
)
def test_slack_mention_authorizes_the_execution_identity_before_dispatch(
    monkeypatch: pytest.MonkeyPatch, route_identity: ExecutionIdentity, expected_token: str,
) -> None:
    routing = _load_slack_app(monkeypatch, rbac_enabled=True)
    monkeypatch.setattr(
        routing, "_match_channel_agents",
        lambda *_args, **_kwargs: [AgentBinding(agent_id="example-agent", execution_identity=route_identity)],
    )
    monkeypatch.setattr(routing.utils, "get_channel_context", lambda *_args: {})
    mint_service_token = AsyncMock(return_value=OboToken(
        access_token="test-service-obo", token_type="Bearer", expires_in=300,
    ))
    monkeypatch.setattr(routing, "impersonate_service_account", mint_service_token)
    post = MagicMock(return_value=SlackChannelRebacDecision(True, True, "allowed"))
    monkeypatch.setattr(
        import_module("authorization"),
        "get_slack_channel_rebac_evaluator",
        lambda: SlackChannelRebacEvaluator(base_url="https://example.test", post_check=post),
    )
    create = MagicMock(return_value={"conversation_id": "example-conversation", "created": True})
    dispatch = MagicMock(return_value={"skipped": True})
    calls = MagicMock()
    calls.attach_mock(post, "authorize_invocation")
    calls.attach_mock(create, "create_conversation")
    calls.attach_mock(dispatch, "dispatch")
    monkeypatch.setattr(routing.sse_client, "create_conversation", create)
    monkeypatch.setattr(routing, "_call_ai", dispatch)

    client = _Client()
    routing.handle_mention(
        _human_mention_event(), say=MagicMock(), client=client,
        context={"obo_token": "test-user-obo", "slack_workspace_id": "example-workspace"},
    )

    post.assert_called_once_with(
        "/api/internal/messaging/authorize-invocation",
        {"provider": "slack", "workspace_id": "example-workspace", "channel_id": "C123", "agent_id": "example-agent"},
        expected_token,
    )
    assert [call[0] for call in calls.mock_calls] == [
        "authorize_invocation", "create_conversation", "dispatch",
    ]
    assert dispatch.call_args.kwargs["agent_id"] == "example-agent"
    assert client.ephemeral_posts == []
    if route_identity.service_account_sub:
        mint_service_token.assert_awaited_once_with(route_identity.service_account_sub)
    else:
        mint_service_token.assert_not_called()


@pytest.mark.parametrize(
    ("initial_mode", "owner_mode", "owner_eligible", "expected_token"),
    [
        ("service_account", "obo_user", True, "test-user-obo"),
        ("obo_user", "service_account", True, "test-owner-obo"),
        ("service_account", "service_account", True, "test-owner-obo"),
        ("service_account", "service_account", False, "test-user-obo"),
    ],
    ids=["restore-user", "restore-service", "restore-different-service", "ineligible-owner-route"],
)
def test_restored_thread_uses_its_owners_eligible_execution_identity(
    monkeypatch: pytest.MonkeyPatch,
    initial_mode: str,
    owner_mode: str,
    owner_eligible: bool,
    expected_token: str,
) -> None:
    routing = _load_slack_app(monkeypatch, rbac_enabled=True)
    channel_config = ChannelConfig(name="#example", agents=[
        AgentBinding(
            agent_id="example-initial",
            users=UsersConfig(enabled=True, listen="mention"),
            execution_identity=ExecutionIdentity(
                mode=initial_mode, service_account_sub="example-initial-service",
            ),
        ),
        AgentBinding(
            agent_id="example-owner",
            users=UsersConfig(enabled=True, listen="message", user_list=None if owner_eligible else ["U999"]),
            execution_identity=ExecutionIdentity(
                mode=owner_mode, service_account_sub="example-owner-service",
            ),
        ),
    ])
    monkeypatch.setattr(routing, "slack_agent_route_mode", lambda: "config")
    monkeypatch.setattr(routing, "_configured_or_route_backed_channel", lambda *_args: channel_config)
    monkeypatch.setattr(routing.utils, "get_channel_context", lambda *_args: {})
    monkeypatch.setattr(routing.slack_context, "build_delta_context", lambda *_args, **_kwargs: "text")
    owner_lookup = MagicMock(return_value="example-owner")
    monkeypatch.setattr(routing.sse_client, "get_slack_thread_agent", owner_lookup)
    mint = AsyncMock(return_value=OboToken(access_token="test-owner-obo", token_type="Bearer", expires_in=300))
    monkeypatch.setattr(routing, "impersonate_service_account", mint)
    post = MagicMock(return_value=SlackChannelRebacDecision(True, True, "allowed"))
    monkeypatch.setattr(
        import_module("authorization"), "get_slack_channel_rebac_evaluator",
        lambda: SlackChannelRebacEvaluator(base_url="https://example.test", post_check=post),
    )
    create = MagicMock(return_value={
        "conversation_id": "example-conversation", "created": False,
        "metadata": {"thread_owner_agent_id": "example-owner"},
    })
    monkeypatch.setattr(routing.sse_client, "create_conversation", create)
    token_at_dispatch: list[str | None] = []

    def dispatch(**_kwargs: object) -> dict[str, bool]:
        token_at_dispatch.append(import_module("sse_client").get_obo_token())
        return {"skipped": True}

    call_agent = MagicMock(side_effect=dispatch)
    monkeypatch.setattr(routing, "_call_ai", call_agent)
    event = {**_human_mention_event(), "thread_ts": "1700000000.000100"}
    routing.handle_mention(event, say=MagicMock(), client=_Client(), context={
        "obo_token": "test-user-obo", "slack_workspace_id": "example-workspace",
    })

    owner_lookup.assert_called_once_with("C123", "1700000000.000100")
    post.assert_called_once_with(
        "/api/internal/messaging/authorize-invocation",
        {"provider": "slack", "workspace_id": "example-workspace", "channel_id": "C123", "agent_id": "example-owner"},
        expected_token,
    )
    assert create.call_args.kwargs["agent_id"] == "example-owner"
    assert create.call_args.kwargs["verify_slack_thread_agent"] is True
    assert call_agent.call_args.kwargs["agent_id"] == "example-owner"
    assert token_at_dispatch == [expected_token]
    if expected_token == "test-owner-obo":
        mint.assert_awaited_once_with("example-owner-service")
    else:
        mint.assert_not_called()


@pytest.mark.parametrize("conversation_channel", ["C123", "C456"], ids=["same-thread", "different-channel"])
def test_review_mention_uses_linked_sender_on_service_account_route(
    monkeypatch: pytest.MonkeyPatch, conversation_channel: str,
) -> None:
    routing = _load_slack_app(monkeypatch, rbac_enabled=True)
    route = AgentBinding(agent_id="example-agent", execution_identity=ExecutionIdentity(
        mode="service_account", service_account_sub="example-service",
    ))
    monkeypatch.setattr(routing, "_match_channel_agents", lambda *_args, **_kwargs: [route])
    routing.sse_client.get_slack_thread_agent.return_value = route.agent_id
    thread = "1700000000.000100"
    routing.sse_client.create_conversation.return_value = {
        "conversation_id": "example-conversation", "created": False,
        "metadata": {"channel_id": conversation_channel, "thread_ts": thread},
    }
    mint = AsyncMock(return_value=OboToken(access_token="example-service-obo", token_type="Bearer", expires_in=300))
    monkeypatch.setattr(routing, "impersonate_service_account", mint)
    authorize = MagicMock(return_value=None)
    monkeypatch.setattr(routing, "_slack_agent_channel_grant_check", authorize)
    outcome = PromptDecision("Applied", "applied", PlatformReviewResume(route.agent_id, "chg_example"))
    submit, resume, dispatch = MagicMock(return_value=outcome), MagicMock(), MagicMock()
    monkeypatch.setattr(routing, "submit_prompt_decision", submit)
    monkeypatch.setattr(routing, "resume_platform_review", resume)
    monkeypatch.setattr(routing, "_call_ai", dispatch)
    context = {"keycloak_user_id": "example-user", "obo_token": "example-user-obo"}
    event = {**_human_mention_event("<@UOWNBOT> approve 012345abcdef"), "thread_ts": thread}

    routing.handle_mention(event, say=MagicMock(), client=_Client(), context=context)

    mint.assert_not_called()
    dispatch.assert_not_called()
    authorize.assert_called_once_with(context, "C123", route.agent_id, route)
    lookup = routing.sse_client.create_conversation.call_args.kwargs
    assert lookup["existing_only"] is True
    assert lookup["bearer_token"] == context["obo_token"] == "example-user-obo"
    if conversation_channel == "C123":
        submit.assert_called_once_with(
            base_url=routing.sse_client.base_url, surface="slack", conversation_id="example-conversation",
            bearer="example-user-obo", command=("approve", "012345abcdef"),
        )
        assert resume.call_args.kwargs["bearer"] == "example-user-obo"
        assert resume.call_args.kwargs["outcome"] == outcome
    else:
        submit.assert_not_called()
        resume.assert_not_called()


def test_bot_mention_channel_grant_denied_silently_drops(monkeypatch: pytest.MonkeyPatch) -> None:
    """Ephemeral messages can't reach a bot — a channel-grant denial must log and drop, not call chat_postEphemeral."""
    app_module = _load_slack_app(monkeypatch)
    monkeypatch.setattr(app_module.utils, "get_bot_info_by_id", lambda _bot_id: ("WorkflowBot", "UWORKFLOWUSER"))
    monkeypatch.setattr(app_module, "_slack_agent_channel_grant_check", lambda *_a, **_k: "denied")
    create_conversation = MagicMock()
    monkeypatch.setattr(app_module.sse_client, "create_conversation", create_conversation)

    client = _Client()
    app_module.handle_mention(_bot_mention_event(), say=MagicMock(), client=client, context={})

    assert client.ephemeral_posts == []
    assert client.channel_posts == []
    create_conversation.assert_not_called()


def test_human_mention_channel_grant_denied_posts_ephemeral(monkeypatch: pytest.MonkeyPatch) -> None:
    """Regression: a human sender's channel-grant denial still posts the ephemeral notice."""
    app_module = _load_slack_app(monkeypatch)
    monkeypatch.setattr(app_module, "_slack_agent_channel_grant_check", lambda *_a, **_k: "denied")

    client = _Client()
    app_module.handle_mention(_human_mention_event(), say=MagicMock(), client=client, context={})

    assert len(client.ephemeral_posts) == 1
    assert client.ephemeral_posts[0]["user"] == "U555"
    assert client.channel_posts == []


def test_bot_mention_agent_access_denied_silently_drops(monkeypatch: pytest.MonkeyPatch) -> None:
    """A bot/workflow sender denied at conversation-create time must drop silently."""
    app_module = _load_slack_app(monkeypatch)
    monkeypatch.setattr(app_module.utils, "get_bot_info_by_id", lambda _bot_id: ("WorkflowBot", "UWORKFLOWUSER"))
    monkeypatch.setattr(app_module, "_slack_agent_channel_grant_check", lambda *_a, **_k: None)
    monkeypatch.setattr(
        app_module.sse_client,
        "create_conversation",
        MagicMock(side_effect=app_module.AgentAccessDeniedError("default-agent")),
    )

    client = _Client()
    app_module.handle_mention(_bot_mention_event(), say=MagicMock(), client=client, context={})

    assert client.ephemeral_posts == []
    assert client.channel_posts == []


def test_human_mention_agent_access_denied_posts_ephemeral(monkeypatch: pytest.MonkeyPatch) -> None:
    """Regression: a human sender denied at conversation-create time still gets an ephemeral notice."""
    app_module = _load_slack_app(monkeypatch)
    monkeypatch.setattr(app_module, "_slack_agent_channel_grant_check", lambda *_a, **_k: None)
    monkeypatch.setattr(
        app_module.sse_client,
        "create_conversation",
        MagicMock(side_effect=app_module.AgentAccessDeniedError("default-agent")),
    )

    client = _Client()
    app_module.handle_mention(_human_mention_event(), say=MagicMock(), client=client, context={})

    assert len(client.ephemeral_posts) == 1
    assert client.ephemeral_posts[0]["user"] == "U555"


def test_bot_mention_empty_text_silently_drops(monkeypatch: pytest.MonkeyPatch) -> None:
    """A bot/workflow mention with no message text drops silently instead of prompting for one."""
    app_module = _load_slack_app(monkeypatch)
    monkeypatch.setattr(app_module.utils, "get_bot_info_by_id", lambda _bot_id: ("WorkflowBot", "UWORKFLOWUSER"))
    say = MagicMock()

    client = _Client()
    app_module.handle_mention(_bot_mention_event(text=""), say=say, client=client, context={})

    say.assert_not_called()
    assert client.ephemeral_posts == []
    assert client.channel_posts == []


def test_human_mention_empty_text_prompts_for_question(monkeypatch: pytest.MonkeyPatch) -> None:
    """Regression: a human mention with no message text still gets the 'include a question' prompt."""
    app_module = _load_slack_app(monkeypatch)
    say = MagicMock()

    client = _Client()
    app_module.handle_mention(_human_mention_event(text=""), say=say, client=client, context={})

    say.assert_called_once()
    assert "include a question" in say.call_args.kwargs["text"]


def test_bot_mention_flags_conversation_owner_is_bot(monkeypatch: pytest.MonkeyPatch) -> None:
    """A bot/app-owned thread must persist metadata.owner_is_bot so stats can
    exclude it from the human leaderboard (bot user IDs look like humans)."""
    app_module = _load_slack_app(monkeypatch)
    monkeypatch.setattr(app_module.utils, "get_bot_info_by_id", lambda _bot_id: ("GitLab", "U05LC2AV99N"))
    monkeypatch.setattr(app_module, "_slack_agent_channel_grant_check", lambda *_a, **_k: None)
    create_conversation = MagicMock(return_value={"conversation_id": "conv-1", "created": True, "metadata": {}})
    monkeypatch.setattr(app_module.sse_client, "create_conversation", create_conversation)
    # Stop right after create so we only assert on the create call.
    monkeypatch.setattr(app_module.sse_client, "update_conversation_metadata", MagicMock())
    monkeypatch.setattr(app_module, "_route_to_agent", MagicMock())

    client = _Client()
    app_module.handle_mention(_bot_mention_event(), say=MagicMock(), client=client, context={})

    create_conversation.assert_called_once()
    metadata = create_conversation.call_args.kwargs["metadata"]
    assert metadata["owner_is_bot"] is True
    assert metadata["owner_connector_id"] == "U05LC2AV99N"
    # The app's display name is persisted so stats can label the "U…" owner_id.
    assert metadata["owner_display_name"] == "GitLab"


def test_human_mention_does_not_flag_owner_is_bot(monkeypatch: pytest.MonkeyPatch) -> None:
    """Regression: human-owned threads must NOT carry owner_is_bot."""
    app_module = _load_slack_app(monkeypatch)
    monkeypatch.setattr(app_module, "_slack_agent_channel_grant_check", lambda *_a, **_k: None)
    create_conversation = MagicMock(return_value={"conversation_id": "conv-1", "created": True, "metadata": {}})
    monkeypatch.setattr(app_module.sse_client, "create_conversation", create_conversation)
    monkeypatch.setattr(app_module.sse_client, "update_conversation_metadata", MagicMock())
    monkeypatch.setattr(app_module, "_route_to_agent", MagicMock())

    client = _Client()
    app_module.handle_mention(_human_mention_event(), say=MagicMock(), client=client, context={})

    create_conversation.assert_called_once()
    metadata = create_conversation.call_args.kwargs["metadata"]
    assert metadata["owner_connector_id"] == "U555"
    assert "owner_is_bot" not in metadata
    assert "owner_display_name" not in metadata


def test_bot_mention_passes_resolved_sender_id_not_own_bot_id(monkeypatch: pytest.MonkeyPatch) -> None:
    """The sender bot's resolved user id must reach routing — not CAIPE's own bot_user_id from auth_test().

    Regression for a variable-shadowing bug where the local name holding the
    sender's resolved bot user id was later overwritten by CAIPE's own
    bot_user_id (from client.auth_test()), silently breaking bot_list
    matching by user id.
    """
    app_module = _load_slack_app(monkeypatch)
    monkeypatch.setattr(app_module.utils, "get_bot_info_by_id", lambda _bot_id: ("WorkflowBot", "UWORKFLOWUSER"))

    captured: dict[str, object] = {}

    def _capture_and_stop(*_args: object, **kwargs: object):
        captured.update(kwargs)
        raise RuntimeError("stop after capturing match kwargs")

    monkeypatch.setattr(app_module, "_match_channel_agents", _capture_and_stop)

    client = _Client()
    app_module.handle_mention(_bot_mention_event(), say=MagicMock(), client=client, context={})

    assert captured["is_bot"] is True
    assert captured["bot_username"] == "WorkflowBot"
    assert captured["bot_user_id"] == "UWORKFLOWUSER"
    assert captured["bot_user_id"] != "UOWNBOT"
