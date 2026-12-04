"""Mandatory approval of a caller-bound, live ownership-verified mutation plan."""

import asyncio
import hashlib
import json
import logging
import re
from datetime import datetime, timezone
from typing import Any, Protocol
from uuid import uuid4

import httpx
from jsonschema import Draft202012Validator
from jsonschema.exceptions import ValidationError
from langchain_core.tools import BaseTool, StructuredTool
from langgraph.func import task
from langgraph.types import interrupt

from dynamic_agents.auth.jwks_validate import InvalidTokenError, validate_bearer_jwt
from dynamic_agents.auth.token_context import get_caller_token
from dynamic_agents.models import UserContext
from dynamic_agents.services.protected_action_models import OwnershipPolicy, check_ownership_conditions

logger = logging.getLogger(__name__)
PROTECTED_ACTION = "protected_action"


class ProtectedActionTool(StructuredTool):
    """Trusted local gate type; remote MCP metadata cannot exempt tool approval."""


class ActionProvider(Protocol):
    """Providers bind plans to caller/action/arguments and fence confirm replays."""

    async def prepare(self, arguments: dict[str, Any], ownership: dict[str, str | None] | None) -> dict[str, Any]: ...

    async def confirm(self, plan: dict[str, Any]) -> dict[str, Any]: ...


def fingerprint(value: Any) -> str:
    """Compare canonical JSON, including types (True must not equal 1)."""
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).hexdigest()


def ownership_conditions(user: UserContext, policy: OwnershipPolicy) -> dict[str, str | None]:
    """Resolve immutable narrowing conditions for the backend to recheck live."""
    conditions: dict[str, str | None] = {}
    for rule in policy.rules:
        expected = user.email if rule.claim == "email" else user.sub if rule.claim == "sub" else user.raw_claims.get(rule.claim)
        if rule.email_domain:
            parts = expected.split("@") if isinstance(expected, str) else []
            expected = parts[0] if len(parts) == 2 and parts[0] and parts[1] == rule.email_domain else None
        conditions[rule.resource_key] = expected if isinstance(expected, str) and expected else None
    return conditions


def check_ownership(attributes: Any, user: UserContext, policy: OwnershipPolicy) -> None:
    """Use only authenticated claims and backend-read attributes, never chat input."""
    check_ownership_conditions(attributes, ownership_conditions(user, policy))


def _check_expiry(plan: dict[str, Any]) -> None:
    expiry = datetime.fromisoformat(plan["expiresAt"])
    if expiry.tzinfo is None or expiry <= datetime.now(timezone.utc):
        raise ValueError("The prepared action has expired; check live state before a new request")


async def _verified_caller(user: UserContext) -> UserContext:
    bearer = get_caller_token(user)
    if not bearer or not user.sub:
        raise ValueError("A signed-in user token and stable subject are required")
    try:
        claims = await asyncio.to_thread(validate_bearer_jwt, bearer)
    except InvalidTokenError as error:
        raise ValueError("The caller bearer could not be verified") from error
    if claims.get("sub") != user.sub:
        raise ValueError("The bearer does not match the action caller")
    # X-User-Context and raw_claims are not ownership evidence. Resolve claims
    # from the current cryptographically verified bearer on every operation.
    return UserContext(email=claims.get("email", ""), sub=user.sub, raw_claims=claims)


def protected_resume_payload(resume_data: str, pending: dict[str, Any]) -> dict[str, Any]:
    """Bind a strict native Approve/Reject response to the trusted checkpoint."""
    data = json.loads(resume_data)
    if not isinstance(data, dict) or data.get("type") != "tool_approval":
        raise ValueError("An explicit action approval or rejection is required")
    if data.get("interrupt_id") != pending["interrupt_id"]:
        raise ValueError("Approval does not match the displayed action request")
    decisions = data.get("decisions", [data])
    if not isinstance(decisions, list) or len(decisions) != 1 or not isinstance(decisions[0], dict):
        raise ValueError("Approve or reject exactly one protected action")
    decision = decisions[0]
    choice = decision.get("decision")
    if not isinstance(choice, str) or choice not in {"approve", "reject"} or "edited_args" in decision or "edited_args" in data:
        raise ValueError("Protected actions cannot be edited during approval")
    if decision.get("tool_name", pending["tool_name"]) != pending["tool_name"]:
        raise ValueError("Approval does not match the pending action tool")
    return {"decisions": [{"type": choice, PROTECTED_ACTION: pending[PROTECTED_ACTION]}]}


def create_protected_action_tool(
    *, name: str, description: str, parameters: dict[str, Any], user: UserContext,
    provider: ActionProvider, binding: Any, ownership: OwnershipPolicy | None = None,
) -> BaseTool:
    """Shared intrinsic gate for app, MCP and typed provider adapters."""
    if name == "request_user_input":
        raise ValueError("Protected actions cannot use the reserved form-input tool name")
    Draft202012Validator.check_schema(parameters)
    if parameters.get("type") != "object":
        raise ValueError("Protected action parameters must be an object schema")
    nodes: list[Any] = [parameters]
    while nodes:
        node = nodes.pop()
        if isinstance(node, dict):
            if "$ref" in node or "$dynamicRef" in node:
                raise ValueError("Protected action parameters require inline schemas without references")
            nodes.extend(node.values())
        elif isinstance(node, list):
            nodes.extend(node)
    validator = Draft202012Validator(parameters)
    policy_binding = fingerprint({"name": name, "parameters": parameters, "provider": binding,
                                  "ownership": ownership.model_dump() if ownership else None, "subject": user.sub})

    @task(name="prepare_protected_action")
    async def prepare(arguments: dict[str, Any]) -> dict[str, Any]:
        caller = await _verified_caller(user)
        validator.validate(arguments)
        conditions = ownership_conditions(caller, ownership) if ownership else None
        response = await provider.prepare(arguments, conditions)
        if not isinstance(response, dict) or response.get("action") != name or fingerprint(response.get("arguments")) != fingerprint(arguments):
            raise ValueError("The prepared action does not match the requested arguments")
        if fingerprint(response.get("ownershipConditions")) != fingerprint(conditions):
            raise ValueError("The provider did not bind the configured ownership conditions")
        request_id = response.get("requestId")
        if not isinstance(request_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", request_id):
            raise ValueError("The provider returned an invalid action request ID")
        if not isinstance(response.get("target"), dict) or not response["target"] or response.get("ownershipVerified") is not True:
            raise ValueError("The provider did not verify a live owned target")
        if ownership:
            check_ownership(response.get("ownershipAttributes"), caller, ownership)
        # Persist only the public plan and its binding, never provider responses
        # containing credentials or the captured caller bearer.
        plan = {key: response[key] for key in ("requestId", "target", "expiresAt")}
        # Backend IDs need only be unique within their own provider. Each gate
        # also gets a checkpointed nonce so stale cards cannot cross providers.
        plan["approvalId"] = uuid4().hex
        plan["ownershipConditions"] = conditions
        if ownership:
            plan["ownershipAttributes"] = response["ownershipAttributes"]
        _check_expiry(plan)
        plan["binding"] = fingerprint({"policy": policy_binding, "arguments": arguments, **plan})
        plan["policy"] = policy_binding
        return plan

    async def execute(**arguments: Any) -> dict[str, Any]:
        try:
            plan = await prepare(arguments)
            if plan["policy"] != policy_binding:
                raise ValueError("Action configuration or caller changed; a new request is required")
            saved = {key: value for key, value in plan.items() if key not in {"binding", "policy"}}
            if plan["binding"] != fingerprint({"policy": policy_binding, "arguments": arguments, **saved}):
                raise ValueError("The prepared action arguments changed")
            _check_expiry(plan)
        except (ValueError, KeyError, TypeError, ValidationError, httpx.HTTPError) as error:
            logger.warning("Protected action preparation denied: action=%s error=%s", name, type(error).__name__)
            return {"status": "denied", "message": "Ownership verification or action preparation failed"}

        receipt = {"tool": name, "requestId": plan["requestId"], "binding": plan["binding"]}
        decision = interrupt({
            PROTECTED_ACTION: receipt,
            "action_requests": [{"name": name, "id": plan["binding"],
                                 "args": {"target": plan["target"], "requestId": plan["requestId"], "expiresAt": plan["expiresAt"]},
                                 "description": description}],
            "review_configs": [{"action_name": name, "allowed_decisions": ["approve", "reject"]}],
        })
        if not isinstance(decision, dict) or decision.get("decisions") != [{"type": "approve", PROTECTED_ACTION: receipt}]:
            return {"status": "cancelled", "message": "The action was not approved; no confirmation was submitted"}
        try:
            _check_expiry(plan)
            caller = await _verified_caller(user)
            if ownership:
                if fingerprint(ownership_conditions(caller, ownership)) != fingerprint(plan["ownershipConditions"]):
                    raise ValueError("The caller ownership claims changed after preparation")
                check_ownership(plan["ownershipAttributes"], caller, ownership)
            result = await provider.confirm(plan)
            if (not isinstance(result, dict) or result.get("status") != "accepted" or result.get("requestId") != plan["requestId"]
                    or fingerprint(result.get("target")) != fingerprint(plan["target"])):
                raise ValueError("The action result does not match the approved plan")
            return {"status": "accepted", "target": plan["target"], "requestId": plan["requestId"],
                    "message": "The provider accepted the action. Recovery and completion require read-only verification."}
        except (ValueError, KeyError, TypeError, httpx.HTTPError) as error:
            logger.warning("Protected action confirmation unverified: action=%s request=%s error=%s", name, plan["requestId"], type(error).__name__)
            return {"status": "unverified", "target": plan["target"],
                    "message": "The action outcome is unverified. Check live state before a new request; no automatic retry was made."}

    return ProtectedActionTool(name=name, description=description, args_schema=parameters, coroutine=execute)
