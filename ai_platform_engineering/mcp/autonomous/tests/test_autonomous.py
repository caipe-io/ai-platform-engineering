"""Exercise native and installed scheduler tools through the real MCP surface."""

import json

import httpx
import pytest
from fastmcp import Client, FastMCP

from mcp_autonomous import autonomous, mcp_server


@pytest.mark.asyncio
async def test_native_and_legacy_tools_share_authenticated_autonomous_boundary(monkeypatch: pytest.MonkeyPatch) -> None:
    calls = []
    real_client = httpx.AsyncClient

    def respond(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        if request.url.path.endswith("/tasks/example") and request.method == "GET":
            return httpx.Response(200, json={"id": "example", "name": "Original", "prompt": "Read status", "version": 4})
        return httpx.Response(200, json={"ok": True})

    monkeypatch.setenv("AUTONOMOUS_API_URL", "https://platform.example.test/api/autonomous")
    monkeypatch.delenv("SCHEDULER_SERVICE_TOKEN", raising=False)
    monkeypatch.setattr(mcp_server, "_caller_token", lambda: "caller-jwt")
    monkeypatch.setattr(autonomous.httpx, "AsyncClient", lambda **kwargs: real_client(transport=httpx.MockTransport(respond), **kwargs))
    server = FastMCP("autonomous")
    mcp_server.register_tools(server)
    autonomous.register_autonomous_tools(server)
    async with Client(server) as client:
        names = {tool.name for tool in await client.list_tools()}
        assert {"create_task", "list_tasks", "list_agents", "update_task", "restore_task_version", "schedule_one_off", "create_schedule", "pause_schedule"} <= names
        await client.call_tool("update_task", {"args": {"task_id": "example", "changes": {"name": "Updated"}}})
        await client.call_tool("get_schedule", {"args": {"schedule_id": "example"}})
    assert [request.url.path for request in calls] == ["/api/autonomous/tasks/example", "/api/autonomous/tasks/example", "/api/autonomous/schedules/example"]
    for request in calls:
        assert request.headers["Authorization"] == "Bearer caller-jwt"
        assert "X-Scheduler-Token" not in request.headers
    payload = json.loads(calls[1].content)
    assert payload == {"id": "example", "name": "Updated", "prompt": "Read status", "version": 4}
