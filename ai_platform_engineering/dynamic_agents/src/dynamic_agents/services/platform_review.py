"""Resume the agent from the checkpoint that saved a platform proposal."""

import json
import re
from typing import Any

from langchain.agents.middleware import AgentMiddleware, AgentState
from langchain.agents.middleware.types import hook_config
from langchain_core.messages import ToolMessage
from langgraph.runtime import Runtime
from langgraph.types import interrupt

from dynamic_agents.auth.token_context import platform_chat_token
from dynamic_agents.services.platform_mcp import PLATFORM_CHANGE_ID_PATTERN, PLATFORM_PROPOSAL_TOOL_NAMES

PLATFORM_REVIEW_TOOL = "platform_change_review"
PLATFORM_REVIEW_TYPE = "platform_change"
PLATFORM_REVIEW_REQUIRED_MESSAGE = "Finish the pending platform review before sending a new message."
PLATFORM_REVIEW_STATUS = ("applied", "cancelled", "expired", "uncertain", "unavailable")
_REVIEW_RESULT = {
    "applied": "The user approved the proposal and the change has been saved. This review is complete.",
    "cancelled": "The user declined the proposal. This change was not saved.",
    "expired": "The proposal expired. This change was not saved.",
    "uncertain": "The save could not be verified. Ask the user to inspect the resource before retrying or starting dependent work.",
    "unavailable": "The review is unavailable to this caller. Its result could not be verified. Do not infer that the change was saved.",
}
PLATFORM_REVIEW_RESOLUTION = "platform_review_resolution"
_CHANGE_ID = re.compile(PLATFORM_CHANGE_ID_PATTERN)


class PlatformReviewResumeError(RuntimeError):
    """A pending platform checkpoint requires a verified proposal outcome."""

    def __init__(self, message: str, *, code: str = "platform_review_required") -> None:
        super().__init__(message)
        self.code = code


def platform_review_turn() -> bool:
    return bool(platform_chat_token.get())


def platform_review_change_id(value: object) -> str | None:
    if not isinstance(value, dict) or value.get("type") != PLATFORM_REVIEW_TYPE:
        return None
    change_id = value.get("change_id")
    return change_id if isinstance(change_id, str) and _CHANGE_ID.fullmatch(change_id) else None


class PlatformChangeReviewMiddleware(AgentMiddleware):
    @hook_config(can_jump_to=["end"])
    async def abefore_model(self, state: AgentState, runtime: Runtime) -> dict[str, Any] | None:
        if not platform_review_turn():
            return None

        proposals: list[tuple[ToolMessage, str]] = []
        for message in reversed(state["messages"]):
            if not isinstance(message, ToolMessage):
                break
            if message.name not in PLATFORM_PROPOSAL_TOOL_NAMES or not message.id or not isinstance(message.artifact, dict):
                continue
            proposal = message.artifact.get("platform_proposal")
            if not isinstance(proposal, dict) or proposal.get("status") not in ("pending", "awaiting_review"):
                continue
            change_id = proposal.get("change_id")
            if isinstance(change_id, str) and _CHANGE_ID.fullmatch(change_id):
                # A shared conversation must remain usable while its owner reviews the separate proposal.
                if proposal.get("shared") is True and message.name == "propose_bot_platform_change":
                    return {"jump_to": "end"}
                proposals.append((message, change_id))

        resolved: list[ToolMessage] = []
        for message, change_id in reversed(proposals):
            outcome = interrupt({"type": PLATFORM_REVIEW_TYPE, "change_id": change_id})
            if (
                not isinstance(outcome, dict) or outcome.get("change_id") != change_id
                or outcome.get("status") not in PLATFORM_REVIEW_STATUS
            ):
                raise PlatformReviewResumeError("Resume with the verified outcome of the pending platform proposal.")
            resolved.append(message.model_copy(update={
                "content": json.dumps({**outcome, "message": _REVIEW_RESULT[outcome["status"]]}),
                "artifact": None,
                "additional_kwargs": {**message.additional_kwargs, PLATFORM_REVIEW_RESOLUTION: True},
            }))

        return {"messages": resolved} if resolved else None
