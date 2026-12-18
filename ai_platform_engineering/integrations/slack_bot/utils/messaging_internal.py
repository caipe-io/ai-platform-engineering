"""Transport for connector-authenticated messaging calls to the BFF."""

from __future__ import annotations

import os
from typing import Literal

import httpx


def post_messaging_request(
    base_url: str,
    path: str,
    payload: dict[str, object],
    *,
    provider: Literal["slack", "webex"],
    execution_token: str | None = None,
) -> dict[str, object]:
    """Send the bot-only credential to the configured BFF without following redirects."""
    credential = os.environ.get(f"{provider.upper()}_MESSAGING_INTERNAL_TOKEN")
    if not credential:
        raise ValueError("Messaging bot credential is not configured")
    headers = {"X-CAIPE-Messaging-Token": credential}
    if execution_token:
        headers["Authorization"] = f"Bearer {execution_token}"
    response = httpx.post(
        f"{base_url.rstrip('/')}{path}", json=payload, headers=headers,
        timeout=10.0, follow_redirects=False,
    )
    response.raise_for_status()
    result = response.json()
    if not isinstance(result, dict) or not isinstance(result.get("data"), dict):
        raise ValueError("Invalid messaging authorization response")
    return result["data"]
