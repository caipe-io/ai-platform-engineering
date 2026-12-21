"""Unit tests for Jira MCP server registration."""

import importlib
import sys
import types

import pytest


def test_server_registration_and_transport(monkeypatch: pytest.MonkeyPatch) -> None:
    """Register the internal comment tool and require a complete TLS configuration."""
    instances = []

    class FakeMCP:
        def __init__(self, name):
            self.name = name
            self.registered_tools = []
            self.run_kwargs = None
            instances.append(self)

        def tool(self):
            def register(func):
                self.registered_tools.append(func.__name__)
                return func

            return register

        def run(self, **kwargs):
            self.run_kwargs = kwargs

    monkeypatch.setitem(sys.modules, "fastmcp", types.SimpleNamespace(FastMCP=FakeMCP))
    monkeypatch.setenv("MCP_MODE", "stdio")

    server = importlib.import_module("server")
    importlib.reload(server)
    server.main()

    assert instances
    assert "add_internal_comment" in instances[-1].registered_tools
    assert instances[-1].run_kwargs == {"transport": "stdio"}

    monkeypatch.setenv("MCP_MODE", "http")
    monkeypatch.setenv("MCP_TLS_CERT_FILE", "/certs/test.crt")
    monkeypatch.delenv("MCP_TLS_KEY_FILE", raising=False)
    with pytest.raises(ValueError, match="MCP_TLS_KEY_FILE"):
        server.main()
    monkeypatch.setenv("MCP_TLS_KEY_FILE", "/certs/test.key")
    server.main()
    assert instances[-1].run_kwargs["uvicorn_config"] == {
        "ssl_certfile": "/certs/test.crt", "ssl_keyfile": "/certs/test.key",
    }
