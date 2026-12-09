"""Exercise native MCP tools and authenticated API failures through FastMCP."""

import json
from types import SimpleNamespace
from typing import Any

import httpx
from httpx import AsyncClient
import pytest
from fastmcp import Client, FastMCP

from mcp_autonomous import mcp_server


ApiFixture = tuple[FastMCP, list[httpx.Request], dict[str, Any]]


@pytest.fixture
def api(monkeypatch: pytest.MonkeyPatch) -> ApiFixture:
  calls = []
  task = {"revision": 0, "id": "example", "name": "Status", "prompt": "Read status", "enabled": False, "dynamic_agent_id": "example-agent", "trigger": {"type": "cron", "schedule": "0 9 * * MON", "timezone": "UTC"}}

  def respond(request: httpx.Request) -> httpx.Response:
    calls.append(request)
    if request.method == "DELETE":
      return httpx.Response(204)
    if request.method in {"POST", "PUT"} and request.content and request.content != b"null":
      task.update(json.loads(request.content))
    if request.url.path.endswith("/agents"):
      return httpx.Response(200, json={"data": {"schedulable": []}})
    if request.url.path.endswith("/tasks") and request.method == "GET":
      return httpx.Response(200, json=[task])
    if request.url.path.endswith("/runs"):
      return httpx.Response(200, json=[])
    return httpx.Response(200, json=task)

  real_client = AsyncClient
  monkeypatch.setenv("AUTONOMOUS_API_URL", "https://platform.example.test/api/autonomous/")
  monkeypatch.setattr(mcp_server, "get_http_request", lambda: SimpleNamespace(headers={"authorization": "Bearer caller-jwt"}))
  monkeypatch.setattr(mcp_server.httpx, "AsyncClient", lambda **kwargs: real_client(transport=httpx.MockTransport(respond), **kwargs))
  server = FastMCP("autonomous")
  mcp_server.register_tools(server)
  return server, calls, task


@pytest.mark.asyncio
async def test_discovery_and_task_lifecycle_preserve_configuration_and_caller(api: ApiFixture) -> None:
  server, calls, task = api
  async with Client(server) as client:
    assert {tool.name for tool in await client.list_tools()} == {
      "restore_task_version", "schedule_one_off", "list_one_off_runs",
      "create_task",
      "list_tasks",
      "list_agents",
      "get_task",
      "update_task",
      "delete_task",
      "run_task",
      "list_task_runs",
    }
    await client.call_tool("create_task", {"args": {"task": task.copy()}})
    await client.call_tool("list_tasks", {})
    await client.call_tool("list_agents", {})
    await client.call_tool("list_task_runs", {"args": {"task_id": "example"}})
    for enabled in [True, False]:
      await client.call_tool("update_task", {"args": {"task_id": "example", "changes": {"enabled": enabled, "id": "cannot-rename"}}})
      payload = json.loads(calls[-1].content)
      assert payload["enabled"] is enabled
      assert payload["id"] == "example"
      assert payload["prompt"] == "Read status"
      assert payload["trigger"]["schedule"] == "0 9 * * MON"
      if enabled:
        await client.call_tool("run_task", {"args": {"task_id": "example"}})
    await client.call_tool("get_task", {"args": {"task_id": "example"}})
    await client.call_tool("delete_task", {"args": {"task_id": "example"}})
  assert calls[-1].method == "DELETE"
  assert all(r.headers["Authorization"] == "Bearer caller-jwt" for r in calls)
  assert all("X-Scheduler-Token" not in r.headers for r in calls)


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [401, 403, 404, 422, 503])
async def test_api_denial_is_a_tool_error_without_retry(api: ApiFixture, monkeypatch: pytest.MonkeyPatch, status: int) -> None:
  server, _, _ = api
  calls = []
  real_client = AsyncClient

  def respond(request: httpx.Request) -> httpx.Response:
    calls.append(request)
    return httpx.Response(status, json={"detail": "Request denied"})

  monkeypatch.setattr(mcp_server.httpx, "AsyncClient", lambda **kwargs: real_client(transport=httpx.MockTransport(respond), **kwargs))
  async with Client(server) as client:
    result = await client.call_tool("get_task", {"args": {"task_id": "foreign"}}, raise_on_error=False)
  assert result.is_error
  assert f"HTTP {status}" in result.content[0].text
  assert len(calls) == 1


@pytest.mark.asyncio
async def test_missing_caller_token_fails_before_network(api: ApiFixture, monkeypatch: pytest.MonkeyPatch) -> None:
  server, calls, _ = api
  monkeypatch.setattr(mcp_server, "get_http_request", lambda: SimpleNamespace(headers={}))
  async with Client(server) as client:
    result = await client.call_tool("list_tasks", {}, raise_on_error=False)
  assert result.is_error
  assert "authenticated caller token" in result.content[0].text
  assert not calls


@pytest.mark.asyncio
async def test_task_results_include_relative_chat_links_without_forwarding_them(api: ApiFixture) -> None:
  server, calls, task = api
  task["chat_conversation_id"] = "task chat"
  async with Client(server) as client:
    for name, args in [
      ("create_task", {"task": task.copy()}),
      ("get_task", {"task_id": "example"}),
      ("update_task", {"task_id": "example", "changes": {"enabled": True}}),
    ]:
      result = await client.call_tool(name, {"args": args})
      assert result.data["chat_url"] == "/chat/task%20chat"
    result = await client.call_tool("list_tasks", {})
    assert result.data[0]["chat_url"] == "/chat/task%20chat"
  assert all("chat_url" not in json.loads(call.content) for call in calls if call.method in {"POST", "PUT"})


@pytest.mark.asyncio
async def test_edit_retries_conflict_without_undoing_concurrent_pause(api: ApiFixture, monkeypatch: pytest.MonkeyPatch) -> None:
  server, _, task = api
  requests = []

  def respond(request: httpx.Request) -> httpx.Response:
    requests.append(request)
    if request.method == "GET":
      return httpx.Response(200, json=task.copy())
    payload = json.loads(request.content)
    if len(requests) == 2:
      task.update(enabled=False, revision=1)
      return httpx.Response(409, json={"detail": "Task changed"})
    assert payload["revision"] == task["revision"]
    task.update(payload, revision=task["revision"] + 1)
    return httpx.Response(200, json=task)

  task["enabled"] = True
  monkeypatch.setattr(mcp_server.httpx, "AsyncClient", lambda **kwargs: AsyncClient(transport=httpx.MockTransport(respond), **kwargs))
  async with Client(server) as client:
    result = await client.call_tool("update_task", {"args": {"task_id": "example", "changes": {"name": "Renamed", "revision": 999}}})
  assert result.data["name"] == "Renamed"
  assert result.data["enabled"] is False
  assert [request.method for request in requests] == ["GET", "PUT", "GET", "PUT"]


@pytest.mark.asyncio
async def test_repeated_conflicts_stop_after_three_attempts(api: ApiFixture, monkeypatch: pytest.MonkeyPatch) -> None:
  server, _, task = api
  requests = []

  def respond(request: httpx.Request) -> httpx.Response:
    requests.append(request)
    return httpx.Response(200, json=task) if request.method == "GET" else httpx.Response(409, json={"detail": "Task changed"})

  monkeypatch.setattr(mcp_server.httpx, "AsyncClient", lambda **kwargs: AsyncClient(transport=httpx.MockTransport(respond), **kwargs))
  async with Client(server) as client:
    result = await client.call_tool("update_task", {"args": {"task_id": "example", "changes": {"name": "Renamed"}}}, raise_on_error=False)
  assert result.is_error
  assert "HTTP 409" in result.content[0].text
  assert len(requests) == 6


@pytest.mark.asyncio
async def test_manual_run_does_not_resume_a_paused_schedule(api: ApiFixture) -> None:
  server, calls, task = api
  assert task["enabled"] is False
  async with Client(server) as client:
    await client.call_tool("run_task", {"args": {"task_id": "example"}})
  assert task["enabled"] is False
  assert [(request.method, request.url.path) for request in calls] == [("POST", "/api/autonomous/tasks/example/run")]


@pytest.mark.asyncio
async def test_native_one_off_and_restore_tools_use_task_ids_and_caller(api: ApiFixture) -> None:
  server, calls, _ = api
  async with Client(server) as client:
    await client.call_tool("schedule_one_off", {"args": {"task_id": "example", "request_id": "7ac9f4f4-e7e6-4cb0-922f-b66f19f25c03", "delay_minutes": 5, "reason": "Check again"}})
    assert calls[-1].url.path == "/api/autonomous/tasks/example/one-off-runs"
    assert json.loads(calls[-1].content) == {"request_id": "7ac9f4f4-e7e6-4cb0-922f-b66f19f25c03", "delay_minutes": 5, "reason": "Check again", "metadata": {}}
    await client.call_tool("list_one_off_runs", {"args": {"task_id": "example", "status": ["pending", "succeeded"]}})
    assert calls[-1].url.params.get_list("status") == ["pending", "succeeded"]
    await client.call_tool("restore_task_version", {"args": {"task_id": "example", "version": 1}})
    assert calls[-1].url.path == "/api/autonomous/tasks/example/restore/1"
  assert all(call.headers["Authorization"] == "Bearer caller-jwt" for call in calls)


@pytest.mark.asyncio
@pytest.mark.parametrize("payload", [{}, {"run_at": "2026-12-10T09:00:00Z", "delay_minutes": 5}, {"run_at": "2026-12-10T09:00:00"}, {"delay_minutes": 5, "owner_id": "other@example.com"}])
async def test_invalid_one_off_arguments_fail_before_network(api: ApiFixture, payload: dict) -> None:
  server, calls, _ = api
  async with Client(server) as client:
    result = await client.call_tool("schedule_one_off", {"args": {"task_id": "example", "request_id": "7ac9f4f4-e7e6-4cb0-922f-b66f19f25c03", **payload}}, raise_on_error=False)
  assert result.is_error
  assert not calls


@pytest.mark.asyncio
async def test_scheduling_results_reuse_the_task_chat_link(api: ApiFixture) -> None:
  server, calls, task = api
  task["chat_conversation_id"] = "task chat"
  async with Client(server) as client:
    for name, args in [
      ("schedule_one_off", {"task_id": "example", "request_id": "7ac9f4f4-e7e6-4cb0-922f-b66f19f25c03", "delay_minutes": 3}),
      ("restore_task_version", {"task_id": "example", "version": 1}),
    ]:
      result = await client.call_tool(name, {"args": args})
      assert result.data["chat_url"] == "/chat/task%20chat"
  assert all("chat_url" not in json.loads(call.content) for call in calls if call.method == "POST" and call.content)
