import json

import pytest

from tools import rest_alert


class FakeResponse:
    status_code = 200
    text = '{"result":"success"}'

    def json(self):
        return {"result": "success", "entity_id": "test-alert"}


class FakeClient:
    def __init__(self, captured):
        self.captured = captured

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        return False

    async def post(self, url, headers, json):
        self.captured.update(url=url, headers=headers, payload=json)
        return FakeResponse()


@pytest.mark.asyncio
async def test_posts_critical_alert_to_allowed_dev_routing_key(monkeypatch):
    monkeypatch.setenv("VICTOROPS_REST_ENDPOINT_KEY", "endpoint-key")
    monkeypatch.setenv("VICTOROPS_ALLOWED_ROUTING_KEYS", "primary")
    captured = {}
    monkeypatch.setattr(rest_alert.httpx, "AsyncClient", lambda **_: FakeClient(captured))

    result = await rest_alert.post_victorops_alert(
        rest_alert.VictorOpsAlert(
            entity_id="test-alert",
            routing_key="primary",
            state_message="test alert",
            entity_display_name="test alert",
        )
    )

    assert json.loads(result)["result"] == "success"
    assert captured["url"].endswith("/endpoint-key/primary")
    assert captured["payload"] == {
        "entity_id": "test-alert",
        "message_type": "critical",
        "state_message": "test alert",
        "entity_display_name": "test alert",
    }


@pytest.mark.asyncio
async def test_rejects_routing_key_outside_environment_allowlist(monkeypatch):
    monkeypatch.setenv("VICTOROPS_REST_ENDPOINT_KEY", "endpoint-key")
    monkeypatch.setenv("VICTOROPS_ALLOWED_ROUTING_KEYS", "primary")

    result = await rest_alert.post_victorops_alert(
        rest_alert.VictorOpsAlert(
            entity_id="test-alert",
            routing_key="secondary",
            state_message="test alert",
        )
    )

    parsed = json.loads(result)
    assert parsed["error"] == "routing_key is not allowed for this environment"


@pytest.mark.asyncio
async def test_requires_an_allowlist(monkeypatch):
    monkeypatch.setenv("VICTOROPS_REST_ENDPOINT_KEY", "endpoint-key")
    monkeypatch.delenv("VICTOROPS_ALLOWED_ROUTING_KEYS", raising=False)

    result = await rest_alert.post_victorops_alert(
        rest_alert.VictorOpsAlert(
            entity_id="test-alert",
            routing_key="primary",
            state_message="test alert",
        )
    )

    assert json.loads(result)["error"] == (
        "VICTOROPS_ALLOWED_ROUTING_KEYS must contain at least one routing key"
    )


@pytest.mark.asyncio
async def test_rejects_non_https_endpoint_before_using_key(monkeypatch):
    monkeypatch.setenv("VICTOROPS_REST_ENDPOINT_KEY", "endpoint-key")
    monkeypatch.setenv("VICTOROPS_ALLOWED_ROUTING_KEYS", "primary")
    monkeypatch.setenv("VICTOROPS_REST_ENDPOINT_URL", "http://example.invalid/alert")
    called = False

    class UnexpectedClient:
        async def __aenter__(self):
            nonlocal called
            called = True
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

    monkeypatch.setattr(rest_alert.httpx, "AsyncClient", lambda **_: UnexpectedClient())
    result = await rest_alert.post_victorops_alert(
        rest_alert.VictorOpsAlert(
            entity_id="test-alert",
            routing_key="primary",
            state_message="test alert",
        )
    )

    assert json.loads(result)["error"] == "VICTOROPS_REST_ENDPOINT_URL must be an https URL"
    assert called is False
