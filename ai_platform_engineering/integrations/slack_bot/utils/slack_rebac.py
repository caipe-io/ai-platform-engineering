"""Authorize Slack channel invocations through the BFF with the execution token."""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass
from typing import Callable, Literal, Optional

import httpx

from .messaging_internal import post_messaging_request

logger = logging.getLogger("caipe.slack_bot.slack_rebac")

SlackChannelRebacReason = Literal[
    "allowed",
    "missing_channel_grant",
    "agent_access_denied",
    "unsupported_action",
    "pdp_unavailable",
]


@dataclass(frozen=True)
class SlackChannelRebacDecision:
    """Decision returned by the Slack channel ReBAC check."""

    allowed: bool
    channel_allowed: bool
    reason: SlackChannelRebacReason


PostCheck = Callable[[str, dict[str, object], str], SlackChannelRebacDecision]


def _default_base_url() -> str:
    return (
        os.environ.get("SLACK_REBAC_API_URL")
        or os.environ.get("CAIPE_UI_URL")
        or os.environ.get("CAIPE_API_URL")
        or ""
    ).rstrip("/")


def _http_post_check(base_url: str, path: str, payload: dict[str, object], token: str) -> SlackChannelRebacDecision:
    try:
        result = post_messaging_request(base_url, path, payload, provider="slack", execution_token=token)
    except (httpx.HTTPError, ValueError) as exc:
        logger.warning("Slack ReBAC check failed (%s)", type(exc).__name__)
        return SlackChannelRebacDecision(
            allowed=False,
            channel_allowed=False,
            reason="pdp_unavailable",
        )

    return SlackChannelRebacDecision(
        allowed=result.get("allowed") is True,
        channel_allowed=result.get("channel_allowed") is True,
        reason=str(result.get("reason") or "pdp_unavailable"),  # type: ignore[arg-type]
    )


class SlackChannelRebacEvaluator:
    """Client for CAIPE Slack channel ReBAC decisions."""

    def __init__(
        self,
        *,
        base_url: Optional[str] = None,
        post_check: Optional[PostCheck] = None,
    ) -> None:
        self.base_url = (base_url or _default_base_url()).rstrip("/")
        self._post_check = post_check

    def _post(self, path: str, payload: dict[str, object], token: str) -> SlackChannelRebacDecision:
        if self._post_check is not None:
            return self._post_check(path, payload, token)
        if not self.base_url:
            return SlackChannelRebacDecision(
                allowed=False,
                channel_allowed=False,
                reason="pdp_unavailable",
            )
        return _http_post_check(self.base_url, path, payload, token)

    def check_channel_grant(
        self,
        *,
        workspace_id: str,
        channel_id: str,
        agent_id: str,
        obo_token: Optional[str],
    ) -> SlackChannelRebacDecision:
        """Check the channel assignment and the selected identity's agent permission."""
        if not obo_token:
            logger.warning(
                "check_channel_grant: no OBO token available for channel=%s agent=%s",
                channel_id,
                agent_id,
            )
            return SlackChannelRebacDecision(
                allowed=False,
                channel_allowed=False,
                reason="pdp_unavailable",
            )

        payload: dict[str, object] = {
            "provider": "slack",
            "workspace_id": workspace_id,
            "channel_id": channel_id,
            "agent_id": agent_id,
        }
        return self._post("/api/internal/messaging/authorize-invocation", payload, obo_token)


_default_evaluator: Optional[SlackChannelRebacEvaluator] = None


def get_slack_channel_rebac_evaluator() -> SlackChannelRebacEvaluator:
    """Return the process-wide Slack ReBAC evaluator."""

    global _default_evaluator
    if _default_evaluator is None:
        _default_evaluator = SlackChannelRebacEvaluator()
    return _default_evaluator
