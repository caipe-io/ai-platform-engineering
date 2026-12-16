# Copyright 2025 CNOE
# SPDX-License-Identifier: Apache-2.0

"""Send alerts through the Splunk On-Call REST Endpoint integration."""

import json
import logging
import os
from typing import Dict, Literal, Optional
from urllib.parse import quote, urlsplit

import httpx
from pydantic import BaseModel, Field


logger = logging.getLogger("mcp_tools")
logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("httpcore").setLevel(logging.WARNING)

DEFAULT_ENDPOINT_URL = (
    "https://alert.victorops.com/integrations/generic/20131114/alert"
)
MessageType = Literal["INFO", "WARNING", "CRITICAL", "ACKNOWLEDGEMENT", "RECOVERY"]


class VictorOpsAlert(BaseModel):
    """Alert fields accepted by the Splunk On-Call REST Endpoint."""

    entity_id: str = Field(min_length=1)
    routing_key: str = Field(min_length=1)
    message_type: MessageType = "CRITICAL"
    state_message: str = Field(min_length=1)
    entity_display_name: Optional[str] = None
    monitoring_tool: Optional[str] = None
    annotations: Optional[Dict[str, str]] = None


def _allowed_routing_keys() -> set[str]:
    configured = os.getenv("VICTOROPS_ALLOWED_ROUTING_KEYS", "")
    return {key.strip().lower() for key in configured.split(",") if key.strip()}


async def post_victorops_alert(alert: VictorOpsAlert) -> str:
    """Trigger, acknowledge, or resolve an alert through a routing key.

    The endpoint key is an integration credential, not a data API key. The
    deployment must provide a non-empty routing-key allowlist.
    """

    endpoint_key = os.getenv("VICTOROPS_REST_ENDPOINT_KEY")
    if not endpoint_key:
        return json.dumps({"error": "VICTOROPS_REST_ENDPOINT_KEY is not configured"}, indent=2)

    allowed_keys = _allowed_routing_keys()
    if not allowed_keys:
        return json.dumps(
            {"error": "VICTOROPS_ALLOWED_ROUTING_KEYS must contain at least one routing key"},
            indent=2,
        )
    if alert.routing_key.lower() not in allowed_keys:
        return json.dumps(
            {
                "error": "routing_key is not allowed for this environment",
                "allowed_routing_keys": sorted(allowed_keys),
            },
            indent=2,
        )

    base_url = os.getenv("VICTOROPS_REST_ENDPOINT_URL", DEFAULT_ENDPOINT_URL).rstrip("/")
    parsed_url = urlsplit(base_url)
    if parsed_url.scheme.lower() != "https" or not parsed_url.netloc:
        return json.dumps(
            {"error": "VICTOROPS_REST_ENDPOINT_URL must be an https URL"},
            indent=2,
        )
    url = (
        f"{base_url}/{quote(endpoint_key, safe='')}/"
        f"{quote(alert.routing_key, safe='')}"
    )
    payload = {
        "entity_id": alert.entity_id,
        "message_type": alert.message_type.lower(),
        "state_message": alert.state_message,
    }
    for field in ("entity_display_name", "monitoring_tool", "annotations"):
        value = getattr(alert, field)
        if value is not None:
            payload[field] = value

    try:
        async with httpx.AsyncClient(timeout=30) as client:
            response = await client.post(
                url,
                headers={"Content-Type": "application/json", "Accept": "application/json"},
                json=payload,
            )
        if response.status_code not in (200, 201, 202, 204):
            return json.dumps(
                {"error": f"REST Endpoint request failed: HTTP {response.status_code}"},
                indent=2,
            )
        try:
            result = response.json()
        except ValueError:
            result = {"status": "success", "raw_response": response.text}
        return json.dumps(result, indent=2, default=str)
    except httpx.RequestError as exc:
        del exc
        logger.error("Splunk On-Call REST Endpoint request failed")
        return json.dumps({"error": "Splunk On-Call REST Endpoint request failed"}, indent=2)
