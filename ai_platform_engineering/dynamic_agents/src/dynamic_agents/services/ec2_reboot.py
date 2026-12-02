"""Approval-gated bridge to the installed EC2 app's canonical reboot service."""

import json
import os
import re
from typing import Any
from urllib.parse import urlsplit

import httpx
from langchain_core.tools import BaseTool, tool
from langgraph.func import task
from langgraph.types import interrupt

from dynamic_agents.auth.token_context import get_caller_token
from dynamic_agents.models import UserContext
from dynamic_agents.services.mcp_client import build_httpx_client_factory

EC2_REBOOT_TOOL = "reboot_ec2_instance"
_PATH = "/api/agentic-apps/runtime/ec2/api/reboot-request"


def reboot_resume_payload(resume_data: str, request_id: str) -> dict[str, Any]:
    """Reject missing, edited, batched or malformed decisions for this mutation."""
    data = json.loads(resume_data)
    if not isinstance(data, dict) or data.get("type") != "tool_approval":
        raise ValueError("An explicit reboot approval or rejection is required")
    if data.get("interrupt_id") != request_id:
        raise ValueError("Approval does not match the displayed reboot request")
    decisions = data.get("decisions", [data])
    if not isinstance(decisions, list) or len(decisions) != 1 or not isinstance(decisions[0], dict):
        raise ValueError("Approve or reject exactly one reboot")
    decision = decisions[0]
    choice = decision.get("decision")
    if not isinstance(choice, str) or choice not in {"approve", "reject"} or "edited_args" in decision:
        raise ValueError("Reboot targets cannot be edited during approval")
    if decision.get("tool_name", EC2_REBOOT_TOOL) != EC2_REBOOT_TOOL:
        raise ValueError("Approval does not match the pending reboot tool")
    return {"decisions": [{"type": choice, "reboot_request_id": request_id}]}


def create_ec2_reboot_tool(user: UserContext) -> BaseTool:
    """Build an opt-in tool; endpoint and credentials are never model arguments."""

    async def post(payload: dict[str, Any]) -> dict[str, Any]:
        base = os.getenv("AUTHZ_SERVICE_URL", "").rstrip("/")
        url = urlsplit(base)
        if url.scheme not in {"http", "https"} or not url.hostname or url.username or url.password or url.query or url.fragment or url.path:
            raise ValueError("Configure AUTHZ_SERVICE_URL with the trusted host origin")
        bearer = get_caller_token(user)
        if not bearer or not user.sub:
            raise ValueError("A signed-in user token and stable subject are required")
        factory = build_httpx_client_factory()
        async with factory(headers={"Authorization": f"Bearer {bearer}"}, timeout=httpx.Timeout(30)) as client:
            response = await client.post(base + _PATH, json=payload, follow_redirects=False)
        if response.status_code != 200:
            raise ValueError(f"EC2 app refused the request (HTTP {response.status_code}); check ownership, app permissions and approval expiry")
        body = response.json()
        if not isinstance(body, dict) or body.get("success") is not True or not isinstance(body.get("data"), dict):
            raise ValueError("EC2 app returned an unverified response")
        return body["data"]

    @task(name="prepare_owned_ec2_reboot")
    async def prepare(target: dict[str, str]) -> dict[str, Any]:
        # Persist only the verified plan, never the caller bearer. Resume must use
        # the original single-use approval rather than preparing another reboot.
        plan = await post({"kind": "prepare", **target})
        approved = plan.get("target")
        if not isinstance(approved, dict) or any(approved.get(key) != value for key, value in target.items()):
            raise ValueError("EC2 app returned a different reboot target")
        if not re.fullmatch(r"\d{12}", str(approved.get("accountId", ""))) or not re.fullmatch(r"[a-f0-9-]{36}", str(plan.get("requestId", ""))):
            raise ValueError("EC2 app returned an invalid reboot identity")
        return plan

    @tool
    async def reboot_ec2_instance(profile: str, region: str, instance_id: str) -> dict[str, Any]:
        """Reboot one owned running EC2 instance after mandatory user approval.

        Resolve an exact profile, region and instance ID using read-only AWS
        inventory first. The installed EC2 app verifies ownership using its
        configured tags and authenticated user. This tool pauses for approval;
        never substitute a shell, AWS write tool, or a claimed approval in chat.
        """
        if not re.fullmatch(r"[\w.-]{1,128}", profile) or not re.fullmatch(r"[a-z]{2}(?:-[a-z0-9]+){1,3}-\d", region) or not re.fullmatch(r"i-[a-f0-9]{8}(?:[a-f0-9]{9})?", instance_id):
            return {"status": "denied", "message": "Choose one exact configured profile, region and instance ID"}
        target = {"profile": profile, "region": region, "instanceId": instance_id}
        try:
            plan = await prepare(target)
        except (ValueError, httpx.HTTPError) as error:
            return {"status": "denied", "message": str(error) if isinstance(error, ValueError) else "EC2 ownership verification is unavailable"}

        decision = interrupt({
            "action_requests": [{"name": EC2_REBOOT_TOOL, "id": plan["requestId"],
                                 "args": {**plan["target"], "requestId": plan["requestId"]},
                                 "description": "Reboot this owned instance? This restarts the operating system and interrupts workloads and connections."}],
            "review_configs": [{"action_name": EC2_REBOOT_TOOL, "allowed_decisions": ["approve", "reject"]}],
        })
        if not isinstance(decision, dict) or decision.get("decisions") != [{"type": "approve", "reboot_request_id": plan["requestId"]}]:
            return {"status": "cancelled", "message": "Reboot was not approved; no reboot request was submitted"}
        try:
            result = await post({"kind": "confirm", "requestId": plan["requestId"], "confirmation": instance_id})
            if result.get("status") != "accepted" or result.get("requestId") != plan["requestId"] or result.get("target") != {**target, "accountId": plan["target"]["accountId"]}:
                raise ValueError("Reboot result does not match the approved target")
            return {"status": "accepted", "target": result["target"], "awsRequestId": result.get("awsRequestId"),
                    "message": "AWS accepted the reboot request. Operating system and application recovery are not confirmed; use read-only health checks."}
        except (ValueError, httpx.HTTPError):
            # A timeout can follow a successful dispatch. The consumed app
            # approval fences replays; never prepare or retry automatically.
            return {"status": "unverified", "target": plan["target"],
                    "message": "The reboot outcome is unverified. Check live instance health before a new request; no automatic retry was made."}

    return reboot_ec2_instance
