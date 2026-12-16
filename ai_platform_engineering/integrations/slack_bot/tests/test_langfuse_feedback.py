"""
Tests for feedback scoring via the unified /api/feedback endpoint.
"""

from unittest.mock import MagicMock, patch

import pytest

from ai_platform_engineering.integrations.slack_bot.utils.scoring import submit_feedback_score
from ai_platform_engineering.integrations.slack_bot.utils.oauth2_client import OAuth2ClientCredentials
from ai_platform_engineering.integrations.slack_bot.utils.session_manager import SessionManager


@pytest.mark.parametrize("status", [307, 308, 401])
@patch("ai_platform_engineering.integrations.slack_bot.utils.oauth2_client.requests.post")
def test_token_grant_rejects_redirects_and_keeps_response_private(mock_post: MagicMock, status: int) -> None:
  client = OAuth2ClientCredentials("https://identity.example.test/token", "example-bot", "example-secret")
  response = mock_post.return_value
  response.status_code = status
  response.ok = status < 400
  response.text = "example-private-marker"
  response.json.return_value = {"access_token": "untrusted"}
  with pytest.raises(RuntimeError, match=f"HTTP {status}$") as error:
    client.get_access_token()
  assert "example-private-marker" not in str(error.value)
  assert mock_post.call_args.kwargs["allow_redirects"] is False
  response.json.assert_not_called()


class TestScoringUtility:
  """Tests for submit_feedback_score calling the unified /api/feedback endpoint."""

  @pytest.fixture(autouse=True)
  def service_credential(self, monkeypatch):
    monkeypatch.delenv("CAIPE_UI_URL", raising=False)
    monkeypatch.delenv("KEYCLOAK_BOT_CLIENT_SECRET", raising=False)
    with patch(
      "ai_platform_engineering.integrations.slack_bot.utils.scoring.service_account_token",
      return_value="test-service-token",
    ) as token:
      yield token

  def _make_session_manager(self):
    return SessionManager()

  def _make_slack_client(self, email="test@example.com"):
    mock = MagicMock()
    mock.users_info.return_value = {"user": {"profile": {"email": email}}}
    return mock

  def _make_config(self, channel_id="C123", channel_name="#test-channel"):
    mock_channel_config = MagicMock()
    mock_channel_config.name = channel_name
    mock_config = MagicMock()
    mock_config.channels = {channel_id: mock_channel_config}
    return mock_config

  @patch("ai_platform_engineering.integrations.slack_bot.utils.scoring.requests.post")
  def test_calls_feedback_api(self, mock_post, monkeypatch):
    """Test that submit_feedback_score calls POST /api/feedback."""
    monkeypatch.setenv("CAIPE_API_URL", "http://ui:3000")
    monkeypatch.setenv("SLACK_WORKSPACE_URL", "https://slack.test")

    mock_response = MagicMock()
    mock_response.status_code = 200
    mock_response.json.return_value = {"success": True}
    mock_post.return_value = mock_response

    result = submit_feedback_score(
      thread_ts="thread_123",
      user_id="U123",
      channel_id="C123",
      feedback_value="thumbs_up",
      slack_client=self._make_slack_client(),
      session_manager=self._make_session_manager(),
      config=self._make_config(),
      conversation_id="test-conv-id",
    )

    assert result.saved is True
    assert result.suggestion_queued is False
    mock_post.assert_called_once()
    url, kwargs = mock_post.call_args[0][0], mock_post.call_args[1]
    assert url == "http://ui:3000/api/feedback"
    assert kwargs["headers"]["Authorization"] == "Bearer test-service-token"
    assert kwargs["allow_redirects"] is False

    payload = kwargs["json"]
    assert payload["source"] == "slack"
    assert payload["feedbackType"] == "like"
    assert payload["value"] == "thumbs_up"
    # traceId is now always None (trace tracking removed in AG-UI migration)
    assert payload["traceId"] is None
    # conversationId is the server-side ID passed by the caller
    assert payload["conversationId"] == "test-conv-id"
    assert payload["channelId"] == "C123"
    assert payload["channelName"] == "#test-channel"
    assert payload["threadTs"] == "thread_123"
    assert payload["userId"] == "U123"

  @patch("ai_platform_engineering.integrations.slack_bot.utils.scoring.requests.post")
  def test_missing_credentials_prevent_submission(self, mock_post, monkeypatch, service_credential):
    monkeypatch.setenv("CAIPE_API_URL", "http://ui:3000")
    monkeypatch.setenv("SLACK_INTEGRATION_ENABLE_AUTH", "true")
    service_credential.return_value = None
    assert not submit_feedback_score(
      "thread_123", "U123", "C123", "thumbs_up", self._make_slack_client(),
      self._make_session_manager(), self._make_config(), "test-conv-id",
    ).saved
    mock_post.assert_not_called()

  @patch("ai_platform_engineering.integrations.slack_bot.utils.scoring.requests.post")
  def test_scoped_correction_uses_keycloak_bot_credentials(
    self, mock_post: MagicMock, monkeypatch: pytest.MonkeyPatch, service_credential: MagicMock,
  ) -> None:
    monkeypatch.setenv("KEYCLOAK_URL", "https://identity.example.com")
    monkeypatch.setenv("KEYCLOAK_REALM", "example")
    monkeypatch.setenv("KEYCLOAK_BOT_CLIENT_ID", "example-bot")
    monkeypatch.setenv("KEYCLOAK_BOT_CLIENT_SECRET", "example-secret")
    monkeypatch.setenv("SLACK_INTEGRATION_ENABLE_AUTH", "false")
    token_response, feedback_response = MagicMock(), MagicMock()
    token_response.status_code = 200
    token_response.json.return_value = {"access_token": "example-bot-token"}
    feedback_response.status_code = 200
    feedback_response.json.return_value = {"success": True, "suggestionQueued": True}
    mock_post.side_effect = [token_response, feedback_response]

    result = submit_feedback_score(
      thread_ts="1700000000.000001",
      user_id="URESPONDER",
      channel_id="C123",
      feedback_value="thread_correction",
      slack_client=self._make_slack_client(),
      session_manager=self._make_session_manager(),
      config=self._make_config(),
      comment="Use the default region.",
      message_ts="1700000000.000010",
      workspace_id="example-workspace",
      agent_id="example-agent",
    )

    assert result.saved and result.suggestion_queued
    service_credential.assert_not_called()
    token_request, feedback_request = mock_post.call_args_list
    assert token_request.args == ("https://identity.example.com/realms/example/protocol/openid-connect/token",)
    assert token_request.kwargs["allow_redirects"] is False
    assert token_request.kwargs["data"] == {
      "grant_type": "client_credentials",
      "client_id": "example-bot",
      "client_secret": "example-secret",
    }
    assert feedback_request.kwargs["headers"]["Authorization"] == "Bearer example-bot-token"
    payload = feedback_request.kwargs["json"]
    assert payload["workspaceId"] == "example-workspace"
    assert payload["agentId"] == "example-agent"
    assert payload["messageId"] == "1700000000.000010"
    assert payload["userId"] == "URESPONDER"
    assert "conversationId" not in payload

  @patch("ai_platform_engineering.integrations.slack_bot.utils.scoring.requests.post")
  def test_scoped_correction_requires_keycloak_bot_credentials(
    self, mock_post: MagicMock, service_credential: MagicMock,
  ) -> None:
    result = submit_feedback_score(
      thread_ts="1700000000.000001", user_id="URESPONDER", channel_id="C123",
      feedback_value="thread_correction", slack_client=self._make_slack_client(),
      session_manager=self._make_session_manager(), config=self._make_config(),
      comment="Use the default region.", message_ts="1700000000.000010",
      workspace_id="example-workspace", agent_id="example-agent",
    )
    assert not result.saved
    service_credential.assert_not_called()
    mock_post.assert_not_called()

  @pytest.mark.parametrize("configured_url", [None, "http://ui:3000"])
  @patch("ai_platform_engineering.integrations.slack_bot.utils.scoring.requests.post")
  def test_legacy_bot_submits_with_existing_configuration(self, mock_post, configured_url, monkeypatch, service_credential):
    monkeypatch.delenv("SLACK_INTEGRATION_ENABLE_AUTH", raising=False)
    if configured_url:
      monkeypatch.setenv("CAIPE_API_URL", configured_url)
    else:
      monkeypatch.delenv("CAIPE_API_URL", raising=False)
    service_credential.return_value = None
    mock_post.return_value.status_code = 200
    mock_post.return_value.json.return_value = {"success": True}

    assert submit_feedback_score(
      "thread_123", "U123", "C123", "thumbs_up", self._make_slack_client(),
      self._make_session_manager(), self._make_config(), "test-conv-id",
    ).saved
    assert mock_post.call_args.args == (f"{configured_url or 'http://localhost:3000'}/api/feedback",)
    assert "Authorization" not in mock_post.call_args.kwargs["headers"]

  @patch("ai_platform_engineering.integrations.slack_bot.utils.scoring.requests.post")
  def test_permalink_links_to_message(self, mock_post, monkeypatch):
    """Test that permalink deep-links to the bot reply, not the thread."""
    monkeypatch.setenv("CAIPE_API_URL", "http://ui:3000")
    monkeypatch.setenv("SLACK_WORKSPACE_URL", "https://slack.test")

    mock_response = MagicMock()
    mock_response.status_code = 200
    mock_response.json.return_value = {"success": True}
    mock_post.return_value = mock_response

    submit_feedback_score(
      thread_ts="1775145001.897279",
      user_id="U123",
      channel_id="C02AVQ61E3H",
      feedback_value="thumbs_down",
      slack_client=self._make_slack_client(),
      session_manager=self._make_session_manager(),
      config=self._make_config(channel_id="C02AVQ61E3H"),
      conversation_id="test-conv-id",
      message_ts="1775145010.565959",
    )

    payload = mock_post.call_args[1]["json"]
    assert payload["slackPermalink"] == ("https://slack.test/archives/C02AVQ61E3H/p1775145010565959?thread_ts=1775145001.897279&cid=C02AVQ61E3H")
    assert payload["messageId"] == "1775145010.565959"

  @patch("ai_platform_engineering.integrations.slack_bot.utils.scoring.requests.post")
  def test_invalid_message_ts_falls_back_to_thread(self, mock_post, monkeypatch):
    """Test that non-timestamp message_ts (e.g. 'wrong_answer') is ignored."""
    monkeypatch.setenv("CAIPE_API_URL", "http://ui:3000")
    monkeypatch.setenv("SLACK_WORKSPACE_URL", "https://slack.test")

    mock_response = MagicMock()
    mock_response.status_code = 200
    mock_response.json.return_value = {"success": True}
    mock_post.return_value = mock_response

    submit_feedback_score(
      thread_ts="1775145001.897279",
      user_id="U123",
      channel_id="C02AVQ61E3H",
      feedback_value="wrong_answer",
      slack_client=self._make_slack_client(),
      session_manager=self._make_session_manager(),
      config=self._make_config(channel_id="C02AVQ61E3H"),
      conversation_id="test-conv-id",
      message_ts="wrong_answer",  # invalid — from old button format
    )

    payload = mock_post.call_args[1]["json"]
    # Should fall back to thread-level permalink
    assert payload["slackPermalink"] == ("https://slack.test/archives/C02AVQ61E3H/p1775145001897279")
    assert payload["messageId"] is None

  @patch("ai_platform_engineering.integrations.slack_bot.utils.scoring.requests.post")
  def test_api_failure_returns_false(self, mock_post, monkeypatch):
    """Test that API errors are handled gracefully."""
    monkeypatch.setenv("CAIPE_API_URL", "http://ui:3000")
    monkeypatch.setenv("SLACK_WORKSPACE_URL", "")

    mock_response = MagicMock()
    mock_response.status_code = 500
    mock_response.text = "Internal Server Error"
    mock_post.return_value = mock_response

    result = submit_feedback_score(
      thread_ts="thread_123",
      user_id="U123",
      channel_id="C123",
      feedback_value="thumbs_up",
      slack_client=self._make_slack_client(),
      session_manager=self._make_session_manager(),
      config=self._make_config(),
      conversation_id="test-conv-id",
    )

    assert result.saved is False

  @patch("ai_platform_engineering.integrations.slack_bot.utils.scoring.requests.post")
  def test_network_error_returns_false(self, mock_post, monkeypatch):
    """Test that network failures are handled gracefully."""
    monkeypatch.setenv("CAIPE_API_URL", "http://ui:3000")

    mock_post.side_effect = Exception("Connection refused")

    result = submit_feedback_score(
      thread_ts="thread_123",
      user_id="U123",
      channel_id="C123",
      feedback_value="thumbs_up",
      slack_client=self._make_slack_client(),
      session_manager=self._make_session_manager(),
      config=self._make_config(),
      conversation_id="test-conv-id",
    )

    assert result.saved is False

  @patch("ai_platform_engineering.integrations.slack_bot.utils.scoring.requests.post")
  def test_dislike_feedback_type(self, mock_post, monkeypatch):
    """Test that non-thumbs_up values map to feedbackType='dislike'."""
    monkeypatch.setenv("CAIPE_API_URL", "http://ui:3000")
    monkeypatch.setenv("SLACK_WORKSPACE_URL", "")

    mock_response = MagicMock()
    mock_response.status_code = 200
    mock_response.json.return_value = {"success": True}
    mock_post.return_value = mock_response

    submit_feedback_score(
      thread_ts="thread_123",
      user_id="U123",
      channel_id="C123",
      feedback_value="wrong_answer",
      slack_client=self._make_slack_client(),
      session_manager=self._make_session_manager(),
      config=self._make_config(),
      conversation_id="test-conv-id",
      comment="The endpoint doesn't exist",
    )

    payload = mock_post.call_args[1]["json"]
    assert payload["feedbackType"] == "dislike"
    assert payload["value"] == "wrong_answer"
    assert payload["reason"] == "The endpoint doesn't exist"

  @patch("ai_platform_engineering.integrations.slack_bot.utils.scoring.requests.post")
  def test_dm_channel_name(self, mock_post, monkeypatch):
    """Test that DM channels get channelName='DM'."""
    monkeypatch.setenv("CAIPE_API_URL", "http://ui:3000")
    monkeypatch.setenv("SLACK_WORKSPACE_URL", "")

    mock_response = MagicMock()
    mock_response.status_code = 200
    mock_response.json.return_value = {"success": True}
    mock_post.return_value = mock_response

    mock_config = MagicMock()
    mock_config.channels = {}  # DM channels are not in config

    submit_feedback_score(
      thread_ts="thread_123",
      user_id="U123",
      channel_id="D123456",
      feedback_value="thumbs_up",
      slack_client=self._make_slack_client(),
      session_manager=self._make_session_manager(),
      config=mock_config,
      conversation_id="test-conv-id",
    )

    payload = mock_post.call_args[1]["json"]
    assert payload["channelName"] == "DM"
