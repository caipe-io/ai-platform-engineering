"""LLM gateway identity helpers shared by the routing paths."""

import re

from dynamic_agents.config import get_settings
from dynamic_agents.models import DynamicAgentConfig

# Same rule as the UI backend's team slugs (lowercase letters, digits and hyphens, max 63).
_TEAM_SLUG = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")


def default_gateway_team(configured: str | None = None) -> str:
    """Return LLM_GATEWAY_DEFAULT_TEAM, normalised. An invalid slug raises ValueError."""
    raw = get_settings().llm_gateway_default_team if configured is None else configured
    slug = raw.strip().lower() or "platform"
    if not _TEAM_SLUG.match(slug):
        raise ValueError(f'LLM_GATEWAY_DEFAULT_TEAM "{slug}" is not a valid team slug')
    return slug


def resolve_gateway_team(agent: DynamicAgentConfig, default_team: str | None = None) -> str:
    """Return the gateway team_id for an agent: its owning team, else the default team."""
    owner = (agent.owner_team_slug or "").strip().lower()
    return owner or default_gateway_team(default_team)
