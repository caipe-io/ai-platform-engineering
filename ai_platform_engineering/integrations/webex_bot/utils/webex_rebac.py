"""Authorize Webex space invocations through the BFF with the execution token."""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass
from typing import Callable, Literal, Optional

import httpx

from ai_platform_engineering.integrations.slack_bot.utils.messaging_internal import post_messaging_request

logger = logging.getLogger("caipe.webex_bot.webex_rebac")

WebexSpaceRebacReason = Literal[
    "allowed",
    "missing_space_grant",
    "agent_access_denied",
    "unsupported_resource",
    "unsupported_action",
    "pdp_unavailable",
]

PostCheck = Callable[[str, dict[str, object], str], "WebexSpaceRebacDecision"]


@dataclass(frozen=True)
class WebexSpaceRebacDecision:
    allowed: bool
    space_allowed: bool
    reason: WebexSpaceRebacReason


def _default_base_url() -> str:
    return (
        os.environ.get("WEBEX_REBAC_API_URL")
        or os.environ.get("CAIPE_UI_URL")
        or os.environ.get("CAIPE_API_URL")
        or ""
    ).rstrip("/")


def _http_post_check(
    base_url: str, path: str, payload: dict[str, object], token: str
) -> WebexSpaceRebacDecision:
    try:
        result = post_messaging_request(base_url, path, payload, provider="webex", execution_token=token)
    except (httpx.HTTPError, ValueError) as exc:
        logger.warning("Webex ReBAC check failed (%s)", type(exc).__name__)
        return WebexSpaceRebacDecision(
            allowed=False,
            space_allowed=False,
            reason="pdp_unavailable",
        )

    reason = str(result.get("reason") or "pdp_unavailable")
    valid_reasons = {
        "allowed",
        "missing_space_grant",
        "agent_access_denied",
        "unsupported_resource",
        "unsupported_action",
        "pdp_unavailable",
    }
    rebac_reason: WebexSpaceRebacReason = (
        reason if reason in valid_reasons else "pdp_unavailable"  # type: ignore[assignment]
    )
    return WebexSpaceRebacDecision(
        allowed=result.get("allowed") is True,
        space_allowed=result.get("space_allowed") is True,
        reason=rebac_reason,
    )


class WebexRebacEvaluator:
    """Client for CAIPE Webex space ReBAC decisions via the UI BFF."""

    def __init__(
        self,
        *,
        base_url: Optional[str] = None,
        post_check: Optional[PostCheck] = None,
    ) -> None:
        self.base_url = (base_url or _default_base_url()).rstrip("/")
        self._post_check = post_check

    def _post(self, path: str, payload: dict[str, object], token: str) -> WebexSpaceRebacDecision:
        if self._post_check is not None:
            return self._post_check(path, payload, token)
        if not self.base_url:
            return WebexSpaceRebacDecision(
                allowed=False,
                space_allowed=False,
                reason="pdp_unavailable",
            )
        return _http_post_check(self.base_url, path, payload, token)

    def check_space_grant(
        self,
        *,
        bot_id: str,
        workspace_id: str,
        space_id: str,
        agent_id: str,
        obo_token: Optional[str],
    ) -> WebexSpaceRebacDecision:
        """Check the bot installation's assignment and the caller's agent permission."""
        if not obo_token:
            return WebexSpaceRebacDecision(
                allowed=False,
                space_allowed=False,
                reason="pdp_unavailable",
            )
        payload: dict[str, object] = {
            "provider": "webex",
            "workspace_id": workspace_id,
            "space_id": space_id,
            "bot_id": bot_id,
            "agent_id": agent_id,
        }
        return self._post("/api/internal/messaging/authorize-invocation", payload, obo_token)


_default_evaluator: Optional[WebexRebacEvaluator] = None


def get_webex_rebac_evaluator() -> WebexRebacEvaluator:
    global _default_evaluator
    if _default_evaluator is None:
        _default_evaluator = WebexRebacEvaluator()
    return _default_evaluator
