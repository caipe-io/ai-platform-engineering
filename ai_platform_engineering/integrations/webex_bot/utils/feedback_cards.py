# Copyright 2025 CAIPE Contributors
# SPDX-License-Identifier: Apache-2.0
"""Opt-in Webex ratings. Only a bot-authored card can identify the answer."""

from __future__ import annotations

import os
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any

_CATEGORIES = {"accurate": "Accurate", "clear": "Clear", "incorrect": "Incorrect", "missing_detail": "Missing detail"}
_BUTTONS = {"thumbs_up": "👍 Helpful", "thumbs_down": "👎 Not helpful"}


def feedback_cards_enabled() -> bool:
    return (
        os.getenv("WEBEX_FEEDBACK_CARDS_ENABLED", "").strip().lower() == "true"
        and len(os.getenv("WEBEX_LINK_HMAC_SECRET", "").strip().encode()) >= 32
    )


def feedback_card(turn: str) -> dict[str, Any]:
    return {
        "contentType": "application/vnd.microsoft.card.adaptive",
        "content": {
            "type": "AdaptiveCard", "version": "1.3",
            "body": [
                {"type": "TextBlock", "text": "Was this answer helpful?", "weight": "Bolder"},
                {"type": "Input.ChoiceSet", "id": "category", "placeholder": "Reason (optional)",
                 "choices": [{"value": key, "title": label} for key, label in _CATEGORIES.items()]},
            ],
            "actions": [
                {"type": "Action.Submit", "title": label, "data": {"feedbackTurn": turn, "vote": key}}
                for key, label in _BUTTONS.items()
            ],
        },
    }


@dataclass(frozen=True)
class CardVote:
    turn: str
    value: str
    category: str


def verified_vote(action: dict[str, Any], message: dict[str, Any], bot_person_id: str) -> CardVote | None:
    """Check the REST action against the original card, ignoring any actor or routing inputs."""
    inputs = action.get("inputs")
    if not isinstance(inputs, dict) or not bot_person_id or message.get("personId") != bot_person_id:
        return None
    if (not action.get("personId") or action["personId"] == bot_person_id
            or not action.get("roomId") or action["roomId"] != message.get("roomId")
            or action.get("messageId") != message.get("id") or not message.get("parentId")
            or message.get("roomType") not in ("group", "direct")):
        return None
    try:
        age = datetime.now(timezone.utc) - datetime.fromisoformat(str(message.get("created")).replace("Z", "+00:00"))
    except (TypeError, ValueError, OverflowError):
        return None
    if not timedelta(0) <= age <= timedelta(days=30):
        return None
    turn, vote, category = inputs.get("feedbackTurn"), inputs.get("vote"), inputs.get("category") or ""
    if not isinstance(turn, str) or not 0 < len(turn) <= 512 or not isinstance(vote, str) or vote not in _BUTTONS:
        return None
    if not isinstance(category, str) or (category and category not in _CATEGORIES):
        return None
    attachments = message.get("attachments")
    if not isinstance(attachments, list) or len(attachments) != 1 or not isinstance(attachments[0], dict):
        return None
    content = attachments[0].get("content")
    actions = content.get("actions") if isinstance(content, dict) else None
    if isinstance(actions, list) and any(
        isinstance(button, dict) and button.get("type") == "Action.Submit"
        and button.get("data") == {"feedbackTurn": turn, "vote": vote} for button in actions
    ):
        return CardVote(turn, vote, category)
    return None
