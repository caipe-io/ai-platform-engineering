from dynamic_agents.models import DynamicAgentConfig
from dynamic_agents.services.subagent_dispatch import restrict_subagent_tools


def _agent(id_: str, **config: object) -> DynamicAgentConfig:
    return DynamicAgentConfig.model_validate({
        "_id": id_, "name": "Example", "owner_id": "test-user@example.test", "system_prompt": "Help.",
        "model": {"id": "example-model", "provider": "example"}, **config,
    })


def test_inline_child_tool_scope_is_intersected_without_mutating_its_config() -> None:
    parent = _agent(
        "example-parent",
        allowed_tools={"primary": ["read", "list"], "secondary": [], "denied": False, "empty": ["list"]},
        allowed_remote_agents=["example-shared"],
        builtin_tools={
            "curl": {"enabled": True, "allowed_domains": "*.example.test", "https_only": True},
            "wait": {"enabled": True, "max_seconds": 5},
        },
    )
    child = _agent(
        "example-child",
        allowed_tools={"primary": True, "secondary": ["inspect"], "denied": True, "unconfigured": True, "empty": ["inspect"]},
        allowed_remote_agents=["example-private", "example-shared"],
        builtin_tools={
            "curl": {"enabled": True, "allowed_domains": "docs.example.test,example.org", "https_only": False, "allow_non_public_urls": True},
            "fetch_url": {"enabled": True},
            "wait": {"enabled": True, "max_seconds": 10},
        },
    )

    effective = restrict_subagent_tools(parent, child)

    assert effective.allowed_tools == {"primary": ["read", "list"], "secondary": ["inspect"]}
    assert effective.allowed_remote_agents == ["example-shared"]
    assert effective.builtin_tools is not None
    assert effective.builtin_tools.fetch_url is None
    assert effective.builtin_tools.curl is not None
    assert effective.builtin_tools.curl.allowed_domains == "docs.example.test"
    assert effective.builtin_tools.curl.https_only is True
    assert effective.builtin_tools.curl.allow_non_public_urls is False
    assert effective.builtin_tools.wait is not None
    assert effective.builtin_tools.wait.max_seconds == 5
    assert child.allowed_tools["primary"] is True
