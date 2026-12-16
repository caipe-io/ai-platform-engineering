import json

import pytest

from tools import rest_alert


class FakeResponse:
    status_code = 200
    text = '{"result":"success"}'

    def json(self):
        return {"result": "success", "entity_id": "grid-dev-test"}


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
    monkeypatch.setenv("VICTOROPS_ALLOWED_ROUTING_KEYS", "development-non-urgent")
    captured = {}
    monkeypatch.setattr(rest_alert.httpx, "AsyncClient", lambda **_: FakeClient(captured))

    result = await rest_alert.post_victorops_alert(
        rest_alert.VictorOpsAlert(
            entity_id="grid-dev-test",
            routing_key="development-non-urgent",
            state_message="Grid VictorOps real page test",
            entity_display_name="Grid dev page test",
        )
    )

    assert json.loads(result)["result"] == "success"
    assert captured["url"].endswith("/endpoint-key/development-non-urgent")
    assert captured["payload"] == {
        "entity_id": "grid-dev-test",
        "message_type": "critical",
        "state_message": "Grid VictorOps real page test",
        "entity_display_name": "Grid dev page test",
    }


@pytest.mark.asyncio
async def test_rejects_routing_key_outside_environment_allowlist(monkeypatch):
    monkeypatch.setenv("VICTOROPS_REST_ENDPOINT_KEY", "endpoint-key")
    monkeypatch.setenv("VICTOROPS_ALLOWED_ROUTING_KEYS", "development-non-urgent")

    result = await rest_alert.post_victorops_alert(
        rest_alert.VictorOpsAlert(
            entity_id="grid-prod-test",
            routing_key="SRE-Urgent",
            state_message="must not page production",
        )
    )

    parsed = json.loads(result)
    assert parsed["error"] == "routing_key is not allowed for this environment"
