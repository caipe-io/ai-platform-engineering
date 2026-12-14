"""Exercise the API client without contacting a server."""

import asyncio
import os
import sys
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx

os.environ.setdefault("ARGOCD_API_URL", "https://example.test")
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api.client import assemble_nested_body, make_api_request  # noqa: E402


def test_make_api_request() -> None:
    path = "/api/v1/applications"
    client = AsyncMock()
    with patch("api.client.httpx.AsyncClient") as factory:
        factory.return_value.__aenter__.return_value = client

        payload = {"items": [], "total": 0}
        client.get.return_value = httpx.Response(200, json=payload)
        assert asyncio.run(make_api_request(path, token="example")) == (True, payload)

        for status, message in ((404, "Missing"), (500, "Server error")):
            details = {"error": message}
            client.get.return_value = httpx.Response(status, json=details)
            success, data = asyncio.run(make_api_request(path, token="example"))
            assert not success
            assert data["details"] == details
            assert str(status) in data["error"] and message in data["error"]

        body = {"name": "example", "project": "primary"}
        client.post.return_value = httpx.Response(201, json={"created": True})
        result = asyncio.run(make_api_request(path, method="POST", data=body, token="example"))
        assert result == (True, {"created": True})
        assert client.post.await_args.kwargs["json"] == body

        for failure in (httpx.ConnectError("Connection failed"), RuntimeError("Connection failed")):
            client.get.side_effect = failure
            success, data = asyncio.run(make_api_request(path, token="example"))
            assert not success
            assert "Connection failed" in data["error"]


def test_assemble_nested_body() -> None:
    assert assemble_nested_body({}) == {}
    assert assemble_nested_body({"name": "example", "value": "123"}) == {"name": "example", "value": "123"}
    assert assemble_nested_body({
        "metadata_name": "example",
        "metadata_namespace": "secondary",
        "spec_project": "primary",
        "spec_source_repoURL": "https://example.test/repo",
    }) == {
        "metadata": {"name": "example", "namespace": "secondary"},
        "spec": {"project": "primary", "source": {"repoURL": "https://example.test/repo"}},
    }


if __name__ == "__main__":
    test_make_api_request()
    test_assemble_nested_body()
