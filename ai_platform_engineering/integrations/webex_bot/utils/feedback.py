"""Recognize and describe explicit Webex thread feedback."""

import re


def parse_thread_feedback(text: str, bot_name: str | None = None) -> str | None:
    """Extract a correction from a Webex message.

    Args:
        text: The incoming message text.
        bot_name: The bot display name to recognize at the start of the message.

    Returns:
        The correction text, an empty string for a command without text, or
        None when the message is not a correction command.
    """
    candidate = text.strip()
    if bot_name:
        name = re.escape(re.sub(r"\s+\([^()\s@]+@[^()\s]+\)$", "", bot_name).strip())
        candidate = re.sub(rf"^@?{name}\s+", "", candidate, count=1, flags=re.IGNORECASE)
    match = re.fullmatch(
        r"(?:(?:correction|thumbs[- ]down)\s*:|👎\ufe0f?\s*:?)[ \t]*(.*)",
        candidate,
        flags=re.IGNORECASE | re.DOTALL,
    )
    return match.group(1).strip() if match else None
