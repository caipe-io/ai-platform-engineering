"""Verify the connector credential stays on the internal BFF transport."""

from __future__ import annotations

from unittest.mock import patch

import httpx
import pytest

from ..utils.messaging_internal import post_messaging_request

BASE = "https://bff.example.test"
PATH = "/api/internal/messaging/authorize-invocation"


@pytest.mark.parametrize("provider", ["slack", "webex"])
def test_bot_proof_is_separate_from_execution_token(monkeypatch: pytest.MonkeyPatch, provider: str) -> None:
    proof = "a" * 43
    monkeypatch.setenv(f"{provider.upper()}_MESSAGING_INTERNAL_TOKEN", proof)
    request = httpx.Request("POST", BASE + PATH)
    with patch("httpx.post", return_value=httpx.Response(200, json={"data": {"allowed": True}}, request=request)) as post:
        assert post_messaging_request(
            BASE, PATH, {"provider": provider}, provider=provider, execution_token="example-execution",
        ) == {"allowed": True}
    post.assert_called_once_with(
        BASE + PATH, json={"provider": provider},
        headers={"X-CAIPE-Messaging-Token": proof, "Authorization": "Bearer example-execution"},
        timeout=10.0, follow_redirects=False,
    )


def test_execution_token_alone_cannot_be_sent_as_connector_proof(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("SLACK_MESSAGING_INTERNAL_TOKEN", raising=False)
    with patch("httpx.post") as post, pytest.raises(ValueError, match="credential is not configured"):
        post_messaging_request(BASE, PATH, {}, provider="slack", execution_token="example-execution")
    post.assert_not_called()


def test_connector_request_rejects_redirect(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SLACK_MESSAGING_INTERNAL_TOKEN", "a" * 43)
    request = httpx.Request("POST", BASE + PATH)
    response = httpx.Response(307, headers={"Location": "https://other.example.test"}, request=request)
    with patch("httpx.post", return_value=response) as post, pytest.raises(httpx.HTTPStatusError):
        post_messaging_request(BASE, PATH, {}, provider="slack")
    post.assert_called_once()
    assert post.call_args.kwargs["follow_redirects"] is False
