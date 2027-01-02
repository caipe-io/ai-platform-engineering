"""Turn-scoped presentation of trusted prompt proposal results in chat bots."""

from __future__ import annotations

import json
import logging
import re
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any, Literal

import httpx

logger = logging.getLogger(__name__)

PROPOSAL_TOOL = "propose_agent_prompt_edit"
_PROPOSAL_TOOLS = frozenset({PROPOSAL_TOOL, "propose_bot_platform_change"})
PRIVATE_PROMPT_TOOLS = _PROPOSAL_TOOLS | {"inspect_agent_prompt", "inspect_bot_platform_resource", "list_bot_platform_resources"}
SLACK_REVIEW_ACTIONS = {"caipe_platform_approve": "approve", "caipe_platform_reject": "reject"}
SLACK_REVIEW_BLOCK_PREFIX = "caipe_platform_review:"
_CHANGE_ID = re.compile(r"chg_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
_CONFIRMATION_CODE = re.compile(r"[0-9a-f]{12}", re.ASCII | re.IGNORECASE)
_COMMAND = re.compile(r"(approve|reject)[ \t]+(" + _CONFIRMATION_CODE.pattern + r")", re.ASCII | re.IGNORECASE)
_CONTINUE = re.compile(r"(continue)[ \t]+(" + _CHANGE_ID.pattern + r")", re.ASCII | re.IGNORECASE)
_FORMAT_CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]")
_DECISION_UNAVAILABLE = "I couldn't confirm the outcome. Please try again."
_DECISION_NOT_FOUND = "No pending change matches this review in this thread."
_MAX_DIFF_BYTES = 2500


def parse_prompt_decision(text: object) -> tuple[str, str] | None:
    """Accept a standalone decision sent directly by the user."""
    if not isinstance(text, str):
        return None
    match = _COMMAND.fullmatch(text.strip()) or _CONTINUE.fullmatch(text.strip())
    if match is None:
        return None
    return match.group(1).lower(), match.group(2).lower()


def parse_slack_prompt_decision(text: object, bot_user_id: str | None) -> tuple[str, str] | None:
    if isinstance(text, str) and bot_user_id:
        text = text.lstrip().removeprefix(f"<@{bot_user_id}>")
    return parse_prompt_decision(text)


def slack_review_action(body: dict[str, Any]) -> dict[str, Any] | None:
    actions = body.get("actions")
    if body.get("type") != "block_actions" or not isinstance(actions, list) or len(actions) != 1:
        return None
    action = actions[0]
    action_id = action.get("action_id") if isinstance(action, dict) else None
    if isinstance(action_id, str) and action_id in SLACK_REVIEW_ACTIONS:
        return action
    return None


@dataclass(frozen=True)
class PlatformReviewResume:
    agent_id: str
    change_id: str

    def data(self) -> str:
        return json.dumps({"type": "platform_change", "change_id": self.change_id})


@dataclass(frozen=True)
class PromptDecision:
    message: str
    status: Literal["applied", "cancelled", "expired", "uncertain"] | None = None
    resume: PlatformReviewResume | None = None

    @property
    def label(self) -> str:
        if self.status == "applied":
            return "✅ Applied"
        if self.status == "cancelled":
            return "❌ Rejected"
        return self.message


def submit_prompt_decision(
    *,
    base_url: str,
    surface: Literal["slack", "webex"],
    conversation_id: str,
    bearer: str,
    command: tuple[str, str],
    sign: Callable[[str, bytes], dict[str, str]] | None = None,
    slack_thread: tuple[str, str] | None = None,
    agent_id: str | None = None,
) -> PromptDecision:
    """Send the verified inbound decision on behalf of its linked sender."""
    decision, code = command
    if decision == "continue":
        if not agent_id or not _CHANGE_ID.fullmatch(code):
            return PromptDecision(_DECISION_NOT_FOUND)
        return PromptDecision("Continuing the review.", resume=PlatformReviewResume(agent_id, code))
    url = f"{base_url.rstrip('/')}/api/platform/helper/bot-prompt-decision"
    body = json.dumps({
        "surface": surface,
        "conversation_id": conversation_id,
        "confirmation_code": code,
        "decision": decision,
        **({"slack_thread": {"channel_id": slack_thread[0], "thread_ts": slack_thread[1]}} if slack_thread else {}),
    }, separators=(",", ":")).encode()
    headers = {
        "Authorization": f"Bearer {bearer}",
        "Accept": "application/json",
        "Content-Type": "application/json",
    }
    if sign is not None:
        headers.update(sign(url, body))
    try:
        with httpx.Client(timeout=httpx.Timeout(60, connect=5), follow_redirects=False, trust_env=False) as client:
            response = client.post(url, headers=headers, content=body)
        if slack_thread and response.status_code == 403:
            return PromptDecision("You don't have permission to decide this change in this thread.")
        if response.status_code in {400, 401, 403, 404, 410}:
            return PromptDecision(_DECISION_NOT_FOUND)
        if response.status_code == 409:
            issue = response.json()
            if isinstance(issue, dict) and issue.get("code") == "USE_SLACK_REVIEW_BUTTONS":
                return PromptDecision("Use the buttons on the original Slack review.")
            if isinstance(issue, dict) and issue.get("code") == "PLATFORM_CHANGE_APPLYING":
                return PromptDecision("This change is still being applied. Check again in this thread.")
            return PromptDecision("The change is stale or has already been decided. Request a new proposal if needed.")
        response.raise_for_status()
        result = response.json()
    except (httpx.HTTPError, ValueError) as exc:
        logger.warning("Prompt decision failed for %s (type=%s)", surface, type(exc).__name__)
        return PromptDecision(_DECISION_UNAVAILABLE)
    data = result.get("data") if isinstance(result, dict) and result.get("success") is True else None
    if isinstance(data, dict):
        pending = data.get("resume")
        resume = None
        if isinstance(pending, dict):
            agent_id, change_id = pending.get("agent_id"), pending.get("change_id")
            if isinstance(agent_id, str) and agent_id and isinstance(change_id, str) and _CHANGE_ID.fullmatch(change_id):
                resume = PlatformReviewResume(agent_id, change_id)
        if decision == "approve" and data.get("status") == "applied":
            return PromptDecision("Change applied.", "applied", resume)
        if decision == "reject" and data.get("status") == "cancelled":
            return PromptDecision("Change rejected.", "cancelled", resume)
        if data.get("status") == "expired":
            return PromptDecision("Review expired.", "expired", resume)
        if data.get("status") == "uncertain":
            return PromptDecision("The change result could not be verified.", "uncertain", resume)
    return PromptDecision(_DECISION_UNAVAILABLE)


@dataclass(frozen=True)
class PromptReview:
    diff: str
    code: str
    change_id: str
    shared: bool = False
    slack_buttons: bool = False

    @classmethod
    def from_result(cls, content: str) -> PromptReview | None:
        if len(content) > 16_384:
            return None
        try:
            result = json.loads(content)
            if not isinstance(result, dict) or result.get("status") != "awaiting_review":
                return None
            change_id, diff, code = (result.get(key) for key in ("change_id", "diff", "confirmation_code"))
            if not all(isinstance(value, str) for value in (change_id, diff, code)):
                return None
            if not _CHANGE_ID.fullmatch(change_id) or not _CONFIRMATION_CODE.fullmatch(code):
                return None
            if not diff.strip() or len(diff.encode("utf-8")) > _MAX_DIFF_BYTES or _FORMAT_CONTROL.search(diff):
                return None
        except (ValueError, RecursionError):
            return None
        return cls(diff, code.lower(), change_id,
                   shared=result.get("shared") is True, slack_buttons=result.get("slack_buttons") is True)

    def instructions(self) -> str:
        if self.shared:
            return f"Mention the bot in this thread with approve {self.code} or reject {self.code}."
        return f"Reply in this thread with approve {self.code} to apply, or reject {self.code} to discard."

    def slack_blocks(self, *, conversation_id: str, thread_ts: str, reviewer_id: str | None) -> list[dict[str, Any]]:
        blocks: list[dict[str, Any]] = [{
            "type": "rich_text",
            "elements": [
                {"type": "rich_text_section", "elements": [{"type": "text", "text": "Review this change", "style": {"bold": True}}]},
                {"type": "rich_text_preformatted", "elements": [{"type": "text", "text": self.diff}]},
            ],
        }]
        if self.slack_buttons and reviewer_id:
            value = f"{conversation_id}|{thread_ts}|{self.code}"
            blocks.append({
                "type": "actions",
                "block_id": SLACK_REVIEW_BLOCK_PREFIX + self.change_id,
                "elements": [
                    {
                        "type": "button", "action_id": action_id,
                        "text": {"type": "plain_text", "text": decision.capitalize()},
                        "value": value, "visible_to_user_ids": [reviewer_id],
                        **({"style": "primary"} if decision == "approve" else {}),
                    }
                    for action_id, decision in SLACK_REVIEW_ACTIONS.items()
                ],
            })
        elif not self.slack_buttons:
            blocks[0]["elements"].append({"type": "rich_text_section", "elements": [{"type": "text", "text": self.instructions()}]})
        return blocks

    def webex_markdown(self) -> str:
        # Each line starts with a visible margin so prompt text cannot close the fence.
        safe_diff = "\n".join("| " + line for line in self.diff.split("\n"))
        return f"**Review this change**\n\n```\n{safe_diff}\n```\n\n{self.instructions()}"


@dataclass
class PromptProposalReply:
    """Produce a fixed reply from a result correlated with a native proposal tool call."""

    direct: bool
    call_ids: set[str] = field(default_factory=set)
    review: PromptReview | None = None
    malformed_review: bool = False

    @property
    def replaces_reply(self) -> bool:
        return bool(self.review or self.malformed_review or self.call_ids)

    def begin(self, name: str | None, call_id: str | None) -> None:
        if name in _PROPOSAL_TOOLS and call_id:
            self.call_ids.add(call_id)

    def receive_result(self, call_id: str | None, content: str | None) -> None:
        if call_id is None or call_id not in self.call_ids or self.review is not None:
            return
        self.call_ids.discard(call_id)
        if isinstance(content, str):
            # The runtime gives the agent the full structured tool error.
            if content.startswith("ERROR: "):
                return
            review = PromptReview.from_result(content)
            if review and review.shared != self.direct:
                self.review = review
                return
        self.malformed_review = True

    def message(self) -> str | None:
        if self.review is not None:
            return self.review.webex_markdown()
        if self.replaces_reply:
            return "The change tool did not return a complete review. No change was applied."
        return None
