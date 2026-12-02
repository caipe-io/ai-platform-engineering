import importlib
import json
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock, patch

import pytest


@pytest.mark.parametrize("as_text", [True, False])
def test_format_file_reads_minified_json_in_both_store_formats(as_text: bool) -> None:
    builtin_tools = importlib.import_module("dynamic_agents.services.builtin_tools")
    history = {"status": {"history": [{"id": 670, "revisions": ["1.4.0", "commit"]}]}, "padding": "x" * 1200}
    raw = json.dumps(history)
    stored = SimpleNamespace(value={"content": raw if as_text else [raw]})
    store = Mock()
    store.batch.return_value = [stored]
    format_file = builtin_tools.create_format_file_tool(store, lambda: ("owner", "session"))
    path = "/large_tool_results/argocd-history"

    result = format_file.invoke({"file_path": path})

    assert f"{path}_formatted.json" in result
    operation = store.batch.call_args.args[0][0]
    assert operation.key == f"{path}_formatted.json"
    assert json.loads("\n".join(operation.value["content"])) == history


def test_self_identity_returns_agent_id() -> None:
    create_self_identity_tool = getattr(
        importlib.import_module("dynamic_agents.services.builtin_tools"),
        "create_self_identity_tool",
    )

    identity_tool = create_self_identity_tool(
        agent_id="agent-123",
        name="Test Agent",
        description="A test dynamic agent",
        model_id="test-model",
        model_provider="test-provider",
        gradient_theme="ocean",
    )

    result = identity_tool.invoke({"thought": "verify identity"})

    assert result == {
        "id": "agent-123",
        "name": "Test Agent",
        "description": "A test dynamic agent",
        "model_id": "test-model",
        "model_provider": "test-provider",
        "gradient_theme": "ocean",
    }


def test_create_curl_tool_blocks_http() -> None:
    create_curl_tool = getattr(
        importlib.import_module("dynamic_agents.services.builtin_tools"),
        "create_curl_tool",
    )
    curl_tool = create_curl_tool(allowed_domains="*")
    result = curl_tool.invoke({"command": "curl -s http://example.com/api"})
    assert "not supported" in result.lower() or "ERROR" in result


def test_create_curl_tool_blocks_disallowed_domain() -> None:
    builtin_tools = importlib.import_module("dynamic_agents.services.builtin_tools")
    create_curl_tool = getattr(builtin_tools, "create_curl_tool")
    curl_tool = create_curl_tool(allowed_domains="*.allowed.com")
    public_ip_records = [(2, 1, 6, "", ("93.184.216.34", 0))]
    with patch("dynamic_agents.services.builtin_tools.socket.getaddrinfo", return_value=public_ip_records):
        result = curl_tool.invoke({"command": "curl -s https://example.com/api"})
    assert "ERROR" in result
    assert result == "ERROR: Domain 'example.com' is not allowed. Allowed patterns: *.allowed.com"


def test_create_curl_tool_success() -> None:
    builtin_tools = importlib.import_module("dynamic_agents.services.builtin_tools")
    create_curl_tool = getattr(builtin_tools, "create_curl_tool")
    curl_tool = create_curl_tool(allowed_domains="*")
    public_ip_records = [(2, 1, 6, "", ("93.184.216.34", 0))]
    mock_result = MagicMock()
    mock_result.stdout = '{"status": "ok"}'
    mock_result.stderr = ""
    mock_result.returncode = 0
    with patch("dynamic_agents.services.builtin_tools.socket.getaddrinfo", return_value=public_ip_records), \
         patch("subprocess.run", return_value=mock_result):
        result = curl_tool.invoke({"command": "curl -s https://api.example.com/status"})
    assert result == '{"status": "ok"}'


def test_curl_tool_in_builtin_tool_definitions() -> None:
    get_builtin_tool_definitions = getattr(
        importlib.import_module("dynamic_agents.services.builtin_tools"),
        "get_builtin_tool_definitions",
    )
    definitions = get_builtin_tool_definitions()
    ids = [d.id for d in definitions]
    assert "curl" in ids
    curl_def = next(d for d in definitions if d.id == "curl")
    assert curl_def.enabled_by_default is False
    assert any(f.name == "allowed_domains" for f in curl_def.config_fields)


def test_fetch_url_blocks_private_resolved_addresses(monkeypatch) -> None:
    builtin_tools = importlib.import_module("dynamic_agents.services.builtin_tools")
    monkeypatch.setattr(
        builtin_tools,
        "socket",
        SimpleNamespace(SOCK_STREAM=1, getaddrinfo=lambda *args, **kwargs: [(2, 1, 6, "", ("169.254.169.254", 0))]),
        raising=False,
    )

    fetch_url = builtin_tools.create_fetch_url_tool(allowed_domains="*")

    with patch("dynamic_agents.services.builtin_tools.requests.get") as mock_get:
        mock_response = Mock()
        mock_response.text = "metadata"
        mock_response.headers = {"content-type": "text/plain"}
        mock_response.raise_for_status = Mock()
        mock_get.return_value = mock_response

        result = fetch_url.invoke({"url": "https://metadata.example.com/latest/meta-data"})

    assert result.startswith("ERROR:")
    assert "publicly routable" in result
    mock_get.assert_not_called()


def test_create_curl_tool_blocks_private_resolved_addresses() -> None:
    """curl tool must reject URLs whose hostnames resolve to private IPs."""
    builtin_tools = importlib.import_module("dynamic_agents.services.builtin_tools")
    curl_tool = getattr(builtin_tools, "create_curl_tool")(allowed_domains="*")

    with patch("dynamic_agents.services.builtin_tools.socket.getaddrinfo",
               return_value=[(2, 1, 6, "", ("10.0.0.1", 0))]):
        result = curl_tool.invoke({"command": "curl -s https://internal.corp/api"})

    assert "ERROR" in result
    assert "publicly routable" in result


def test_fetch_url_blocks_redirect_to_private_ip() -> None:
    """fetch_url must reject the chain if any redirect hop resolves to a private IP."""
    builtin_tools = importlib.import_module("dynamic_agents.services.builtin_tools")
    fetch_url = getattr(builtin_tools, "create_fetch_url_tool")(allowed_domains="*")

    def fake_getaddrinfo(hostname, *args, **kwargs):
        if hostname == "docs.example.com":
            return [(2, 1, 6, "", ("93.184.216.34", 0))]
        return [(2, 1, 6, "", ("169.254.169.254", 0))]

    redirect_response = Mock()
    redirect_response.status_code = 302
    redirect_response.headers = {"location": "https://redirect.example.com/secret"}

    with patch("dynamic_agents.services.builtin_tools.socket.getaddrinfo", side_effect=fake_getaddrinfo), \
         patch("dynamic_agents.services.builtin_tools.requests.get", return_value=redirect_response):
        result = fetch_url.invoke({"url": "https://docs.example.com/"})

    assert result.startswith("ERROR:")
    assert "publicly routable" in result


def test_fetch_url_blocks_too_many_redirects() -> None:
    """fetch_url must stop and error after exceeding _MAX_FETCH_REDIRECTS hops."""
    builtin_tools = importlib.import_module("dynamic_agents.services.builtin_tools")
    fetch_url = getattr(builtin_tools, "create_fetch_url_tool")(allowed_domains="*")

    redirect_response = Mock()
    redirect_response.status_code = 302
    redirect_response.headers = {"location": "https://docs.example.com/next"}

    with patch("dynamic_agents.services.builtin_tools.socket.getaddrinfo",
               return_value=[(2, 1, 6, "", ("93.184.216.34", 0))]), \
         patch("dynamic_agents.services.builtin_tools.requests.get", return_value=redirect_response):
        result = fetch_url.invoke({"url": "https://docs.example.com/"})

    assert result.startswith("ERROR:")
    assert "Too many redirects" in result
