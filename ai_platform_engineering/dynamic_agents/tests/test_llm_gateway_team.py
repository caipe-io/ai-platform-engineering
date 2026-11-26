"""Gateway team attribution for agents with and without an owning team."""

import pytest

from dynamic_agents.models import DynamicAgentConfig
from dynamic_agents.services.llm_gateway import default_gateway_team, resolve_gateway_team


def _agent(owner_team_slug: str | None = None) -> DynamicAgentConfig:
    return DynamicAgentConfig.model_validate(
        {
            "_id": "agent-example",
            "name": "Example",
            "system_prompt": "Be helpful.",
            "owner_id": "test-user@example.com",
            "model": {"id": "model-example", "provider": "openai"},
            "owner_team_slug": owner_team_slug,
        }
    )


def test_default_team_is_platform(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("LLM_GATEWAY_DEFAULT_TEAM", raising=False)
    assert default_gateway_team("") == "platform"
    assert default_gateway_team(" Team-Example ") == "team-example"


def test_invalid_default_team_fails_loudly() -> None:
    with pytest.raises(ValueError, match="not a valid team slug"):
        default_gateway_team("not a slug")


def test_owning_team_wins() -> None:
    assert resolve_gateway_team(_agent("team-example"), "platform") == "team-example"


@pytest.mark.parametrize("owner", [None, "", "  "])
def test_ownerless_agent_uses_default_team(owner: str | None) -> None:
    assert resolve_gateway_team(_agent(owner), "secondary") == "secondary"
