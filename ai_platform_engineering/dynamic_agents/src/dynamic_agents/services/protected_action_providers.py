"""Caller-authenticated transports for the protected-action prepare/confirm API."""

import logging
import os
from typing import Any
from urllib.parse import urlsplit

import httpx
from langchain_core.messages import ToolMessage
from langchain_core.tools import BaseTool
from langchain_mcp_adapters.client import MultiServerMCPClient

from dynamic_agents.auth.token_context import get_caller_token
from dynamic_agents.models import DynamicAgentConfig, MCPServerConfig, TransportType, UserContext
from dynamic_agents.services.mcp_client import (
    build_httpx_client_factory,
    build_mcp_connection_config,
    resolve_mcp_credential_refs,
)
from dynamic_agents.services.protected_action_models import (
    AppActionTransport,
    McpActionTransport,
    ProtectedActionConfig,
)
from dynamic_agents.services.protected_actions import ActionProvider, create_protected_action_tool

logger = logging.getLogger(__name__)


class AppActionProvider:
    """Route through the installed app proxy, preserving its authn/authz checks."""

    def __init__(self, transport: AppActionTransport, user: UserContext, action: str) -> None:
        self.transport, self.user, self.action = transport.model_copy(deep=True), user, action
        self.base = os.getenv("AUTHZ_SERVICE_URL", "").rstrip("/")

    async def post(self, payload: dict[str, Any]) -> dict[str, Any]:
        base = self.base
        url = urlsplit(base)
        if url.scheme not in {"http", "https"} or not url.hostname or url.username or url.password or url.query or url.fragment or url.path:
            raise ValueError("Configure AUTHZ_SERVICE_URL with the trusted host origin")
        bearer = get_caller_token(self.user)
        if not bearer or not self.user.sub:
            raise ValueError("A signed-in user token and stable subject are required")
        path = f"/api/agentic-apps/runtime/{self.transport.app_id}{self.transport.path}"
        async with build_httpx_client_factory()(headers={"Authorization": f"Bearer {bearer}"}, timeout=httpx.Timeout(30)) as client:
            response = await client.post(base + path, json=payload, follow_redirects=False)
        if response.status_code != 200:
            raise ValueError(f"App refused the protected action (HTTP {response.status_code})")
        body = response.json()
        if not isinstance(body, dict) or body.get("success") is not True or not isinstance(body.get("data"), dict):
            raise ValueError("App returned an unverified action response")
        return body["data"]

    async def prepare(self, arguments: dict[str, Any], ownership: dict[str, str | None] | None) -> dict[str, Any]:
        return await self.post({"kind": "prepare", "action": self.action, "arguments": arguments, "ownership": ownership})

    async def confirm(self, plan: dict[str, Any]) -> dict[str, Any]:
        return await self.post({"kind": "confirm", "action": self.action, "requestId": plan["requestId"]})


class McpActionProvider:
    """Open each operation with the current caller; never retry a mutation."""

    def __init__(self, transport: McpActionTransport, user: UserContext, action: str,
                 server: MCPServerConfig, agent_id: str, gateway_url: str | None) -> None:
        if server.transport not in {TransportType.HTTP, TransportType.SSE}:
            raise ValueError("Protected MCP actions require caller-authenticated HTTP or SSE")
        if any(source.kind != "caller_token" or source.target != "header" for source in server.credential_sources or []):
            raise ValueError("Protected MCP actions require caller-token credential sources")
        self.transport, self.user, self.action = transport, user, action
        self.server, self.agent_id, self.gateway_url = server.model_copy(deep=True), agent_id, gateway_url

    async def call(self, tool_name: str, payload: dict[str, Any]) -> dict[str, Any]:
        bearer = get_caller_token(self.user)
        if not bearer or not self.user.sub:
            raise ValueError("A signed-in caller is required for protected MCP actions")
        connection = build_mcp_connection_config(self.server, agent_gateway_url=self.gateway_url,
                                                 auth_bearer=bearer, agent_id=self.agent_id)
        connection = await resolve_mcp_credential_refs(self.server, connection, credential_client=None, caller_token=bearer)
        try:
            client = MultiServerMCPClient({self.server.id: connection}, handle_tool_errors=False)
            tools = await client.get_tools(server_name=self.server.id)
            matches = [tool for tool in tools if tool.name == tool_name]
            if len(matches) != 1:
                raise ValueError("Protected MCP operation is unavailable or ambiguous")
            result = await matches[0].ainvoke({"type": "tool_call", "id": "protected-action", "name": tool_name, "args": payload})
            artifact = result.artifact if isinstance(result, ToolMessage) and result.status != "error" else None
            body = artifact.get("structured_content") if isinstance(artifact, dict) else None
            if not isinstance(body, dict):
                raise ValueError("Protected MCP tools must return structuredContent")
            return body
        except Exception as error:
            # Translate the MCP transport boundary without exposing credentials
            # or raw provider errors. Remote operations cannot supply interrupts.
            logger.warning("Protected MCP operation failed: server=%s tool=%s error=%s", self.server.id, tool_name, type(error).__name__)
            raise ValueError("Protected MCP operation failed; no automatic retry was made") from error

    async def prepare(self, arguments: dict[str, Any], ownership: dict[str, str | None] | None) -> dict[str, Any]:
        return await self.call(self.transport.prepare_tool, {"action": self.action, "arguments": arguments, "ownership": ownership})

    async def confirm(self, plan: dict[str, Any]) -> dict[str, Any]:
        return await self.call(self.transport.confirm_tool, {"action": self.action, "requestId": plan["requestId"]})


def add_protected_actions(tools: list[BaseTool], config: DynamicAgentConfig, user: UserContext | None,
                          servers: list[MCPServerConfig], gateway_url: str | None) -> list[BaseTool]:
    """Replace allowlisted MCP protocol tools with intrinsically gated actions."""
    result = list(tools)
    if not config.protected_actions:
        return result
    names = [action.name for action in config.protected_actions]
    if len(names) != len(set(names)):
        raise ValueError("Protected action names must be unique")
    if not user:
        raise ValueError("Protected actions require an authenticated caller")
    # Remove all protocol tools together so one action cannot expose another's
    # confirm endpoint, including when the agent allows a whole MCP namespace.
    hidden = {f"{action.transport.server_id}_{name}" for action in config.protected_actions
              if isinstance(action.transport, McpActionTransport)
              for name in (action.transport.prepare_tool, action.transport.confirm_tool)}
    result = [tool for tool in result if tool.name not in hidden]
    for action in config.protected_actions:
        if any(tool.name == action.name for tool in result) or action.name in hidden:
            raise ValueError("Protected action name collides with another tool")
        provider, binding = _provider_for(action, user, config, servers, gateway_url)
        result.append(create_protected_action_tool(name=action.name, description=action.description,
                      parameters=action.parameters, user=user, provider=provider, binding=binding, ownership=action.ownership))
    return result


def _require_mcp_allowlist(config: DynamicAgentConfig, transport: McpActionTransport) -> None:
    allowed = config.allowed_tools.get(transport.server_id, False)
    if allowed is True or isinstance(allowed, list) and (not allowed or {transport.prepare_tool, transport.confirm_tool} <= set(allowed)):
        return
    raise ValueError("Both protected MCP protocol tools must be explicitly allowed")


def _provider_for(action: ProtectedActionConfig, user: UserContext, config: DynamicAgentConfig,
                  servers: list[MCPServerConfig], gateway_url: str | None) -> tuple[ActionProvider, dict[str, Any]]:
    binding = {"config": action.model_dump(), "host": os.getenv("AUTHZ_SERVICE_URL", "")}
    if isinstance(action.transport, AppActionTransport):
        return AppActionProvider(action.transport, user, action.name), binding
    _require_mcp_allowlist(config, action.transport)
    matches = [server for server in servers if server.id == action.transport.server_id and server.enabled]
    if len(matches) != 1:
        raise ValueError("Protected MCP server is unavailable or ambiguous")
    server = matches[0]
    binding.update(server=server.model_dump(mode="json", exclude={"created_at", "updated_at"}), gateway=gateway_url)
    return McpActionProvider(action.transport, user, action.name, server, config.id, gateway_url), binding
