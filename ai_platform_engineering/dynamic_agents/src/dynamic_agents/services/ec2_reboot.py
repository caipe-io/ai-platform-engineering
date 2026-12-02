"""EC2 protocol adapter for the provider-neutral protected-action gate."""

import os
import re
from typing import Any

from langchain_core.tools import BaseTool

from dynamic_agents.models import UserContext
from dynamic_agents.services.protected_action_models import AppActionTransport
from dynamic_agents.services.protected_action_providers import AppActionProvider
from dynamic_agents.services.protected_actions import create_protected_action_tool

EC2_REBOOT_TOOL = "reboot_ec2_instance"


class Ec2RebootProvider(AppActionProvider):
    """Reuse the installed EC2 app's canonical ownership and IAM enforcement."""

    async def prepare(self, arguments: dict[str, Any], ownership: dict[str, str | None] | None) -> dict[str, Any]:
        if ownership is not None:
            raise ValueError("Configure EC2 ownership in its canonical app backend")
        target = {"profile": arguments["profile"], "region": arguments["region"], "instanceId": arguments["instance_id"]}
        plan = await self.post({"kind": "prepare", **target})
        approved = plan.get("target")
        if not isinstance(approved, dict) or any(approved.get(key) != value for key, value in target.items()):
            raise ValueError("EC2 app returned a different reboot target")
        if not re.fullmatch(r"\d{12}", str(approved.get("accountId", ""))):
            raise ValueError("EC2 app returned an invalid account")
        return {**plan, "action": self.action, "arguments": arguments, "ownershipVerified": True}

    async def confirm(self, plan: dict[str, Any]) -> dict[str, Any]:
        target = plan["target"]
        result = await self.post({"kind": "confirm", "requestId": plan["requestId"], "confirmation": target["instanceId"]})
        expected = {key: target[key] for key in ("profile", "region", "instanceId", "accountId")}
        if result.get("target") != expected:
            raise ValueError("EC2 result does not match the approved target")
        return {**result, "target": target}


def create_ec2_reboot_tool(user: UserContext) -> BaseTool:
    """Thin typed adapter; approval, checkpointing and replay checks are shared."""
    transport = AppActionTransport(kind="app", app_id="ec2", path="/api/reboot-request")
    return create_protected_action_tool(
        name=EC2_REBOOT_TOOL,
        description=("Reboot one owned running EC2 instance. Resolve an exact profile, region and instance ID "
                     "using read-only inventory first. The EC2 app verifies its configured ownership tags and IAM; "
                     "this tool requires explicit user approval and interrupts workloads. Check recovery afterward."),
        parameters={"type": "object", "properties": {
            "profile": {"type": "string", "pattern": r"^[\w.-]{1,128}$"},
            "region": {"type": "string", "pattern": r"^[a-z]{2}(?:-[a-z0-9]+){1,3}-\d$"},
            "instance_id": {"type": "string", "pattern": r"^i-[a-f0-9]{8}(?:[a-f0-9]{9})?$"},
        }, "required": ["profile", "region", "instance_id"], "additionalProperties": False},
        user=user, provider=Ec2RebootProvider(transport, user, EC2_REBOOT_TOOL),
        binding={"adapter": "ec2-reboot-v1", "transport": transport.model_dump(), "host": os.getenv("AUTHZ_SERVICE_URL", "")},
    )
