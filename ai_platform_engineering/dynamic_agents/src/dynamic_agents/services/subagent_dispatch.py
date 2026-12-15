"""Execution-owner hook for compiled subagents; no provider credentials in graph state."""

from collections.abc import Awaitable, Callable
from contextvars import ContextVar
from typing import Any

from langchain_core.messages import AIMessage, ToolMessage

from dynamic_agents.models import BuiltinToolsConfig, DynamicAgentConfig, SubAgentRef

subagent_factory: ContextVar[Callable[[SubAgentRef], Awaitable[dict[str, Any]]] | None] = ContextVar(
    "subagent_factory", default=None
)

def _shared_domains(parent: str, child: str) -> str:
    parent_patterns = {pattern.strip().lower() for pattern in parent.split(",")} - {""}
    child_patterns = {pattern.strip().lower() for pattern in child.split(",")} - {""}
    shared = set()
    for parent_pattern in parent_patterns:
        for child_pattern in child_patterns:
            for wider, narrower in ((parent_pattern, child_pattern), (child_pattern, parent_pattern)):
                if wider == "*" or wider == narrower:
                    shared.add(narrower)
                elif wider.startswith("*."):
                    base = wider[2:]
                    domain = narrower.removeprefix("*.")
                    if domain == base or domain.endswith("." + base):
                        shared.add(narrower)
    return ",".join(sorted(shared))


def _shared_builtin_tools(parent: BuiltinToolsConfig | None, child: BuiltinToolsConfig | None) -> BuiltinToolsConfig | None:
    if parent is None or child is None:
        return None
    shared: dict[str, Any] = {}
    for name in ("current_datetime", "user_info", "request_user_input", "self_identity"):
        parent_tool = getattr(parent, name)
        child_tool = getattr(child, name)
        if parent_tool and parent_tool.enabled and child_tool and child_tool.enabled:
            shared[name] = child_tool
    if parent.wait and parent.wait.enabled and child.wait and child.wait.enabled:
        shared["wait"] = child.wait.model_copy(update={"max_seconds": min(parent.wait.max_seconds, child.wait.max_seconds)})
    if parent.fetch_url and parent.fetch_url.enabled and child.fetch_url and child.fetch_url.enabled:
        domains = _shared_domains(parent.fetch_url.allowed_domains, child.fetch_url.allowed_domains)
        if domains:
            shared["fetch_url"] = child.fetch_url.model_copy(update={"allowed_domains": domains})
    if parent.curl and parent.curl.enabled and child.curl and child.curl.enabled:
        domains = _shared_domains(parent.curl.allowed_domains, child.curl.allowed_domains)
        if domains:
            shared["curl"] = child.curl.model_copy(update={
                "allowed_domains": domains,
                "https_only": parent.curl.https_only or child.curl.https_only,
                "allow_non_public_urls": parent.curl.allow_non_public_urls and child.curl.allow_non_public_urls,
            })
    return BuiltinToolsConfig.model_validate(shared)


def restrict_subagent_tools(parent: DynamicAgentConfig, child: DynamicAgentConfig) -> DynamicAgentConfig:
    """Limit an inline child to tool capabilities both agent configurations permit."""
    allowed_tools: dict[str, list[str] | bool] = {}
    for server, child_tools in child.allowed_tools.items():
        parent_tools = parent.allowed_tools.get(server, False)
        if parent_tools is False or child_tools is False:
            continue
        # Legacy empty lists mean server-wide access. An empty intersection must
        # omit the server so discovery never treats the result as server-wide.
        if parent_tools is True or parent_tools == []:
            allowed_tools[server] = child_tools
        elif child_tools is True or child_tools == []:
            allowed_tools[server] = parent_tools
        else:
            shared = [name for name in child_tools if name in parent_tools]
            if shared:
                allowed_tools[server] = shared
    remote_agents = set(parent.allowed_remote_agents)
    return child.model_copy(update={
        "allowed_tools": allowed_tools,
        "builtin_tools": _shared_builtin_tools(parent.builtin_tools, child.builtin_tools),
        "allowed_remote_agents": [agent_id for agent_id in child.allowed_remote_agents if agent_id in remote_agents],
    })


def child_tool_update(data: dict[str, Any]) -> dict[str, Any] | None:
    """Reuse the existing encoders' tool-event contract for Harness children."""
    event, payload = data.get("event_type"), data.get("data", {})
    if event == "tool.started":
        message = AIMessage(content="", tool_calls=[{
            "id": payload["tool_call_id"], "name": payload["tool_name"], "args": payload.get("args", {}),
        }])
    elif event == "tool.completed":
        message = ToolMessage(
            content=f"ERROR: {payload['error']}" if payload.get("error") else str(payload.get("result", "")),
            tool_call_id=payload["tool_call_id"],
            additional_kwargs={"harness_tool_completed": True},
            status="error" if payload.get("error") else "success",
        )
    else:
        return None
    return {"delegate": {"messages": [message]}}
