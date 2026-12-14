from __future__ import annotations

import os
from typing import Any
from unittest.mock import Mock
from uuid import uuid4

import pytest
import requests

from ai_platform_engineering.integrations.slack_bot.utils.cache import CacheResult, ServerCache
from ai_platform_engineering.integrations.webex_bot.utils import webex_space_discovery
from ai_platform_engineering.integrations.webex_bot.utils.webex_space_discovery import (
    WebexSpaceDiscovery,
)


@pytest.fixture(autouse=True)
def _local_cache(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("CAIPE_CACHE_REDIS_URL", raising=False)


class _Response:
    def __init__(
        self,
        payload: dict[str, Any],
        *,
        next_url: str | None = None,
    ) -> None:
        self._payload = payload
        self.links = {"next": {"url": next_url}} if next_url else {}

    def raise_for_status(self) -> None:
        return

    def json(self) -> dict[str, Any]:
        return self._payload


def test_discovery_uses_selected_bot_token_and_filters_direct_rooms(monkeypatch) -> None:
    monkeypatch.setenv("PRIMARY_TOKEN", "secret-token")
    calls: list[dict[str, object]] = []

    def request_get(url: str, **kwargs: object) -> _Response:
        calls.append({"url": url, **kwargs})
        return _Response(
            {
                "items": [
                    {"id": "space-2", "title": "Second", "type": "group"},
                    {"id": "direct-1", "title": "Direct", "type": "direct"},
                    {"id": "space-1", "title": "First", "type": "group"},
                ]
            }
        )

    discovery = WebexSpaceDiscovery(request_get=request_get)  # type: ignore[arg-type]
    result = discovery.list_spaces(bot_id="primary")

    assert [space["name"] for space in result.spaces] == ["First", "Second"]
    assert calls[0]["headers"] == {"Authorization": "Bearer secret-token"}


def test_discovery_cache_is_scoped_by_bot_and_can_be_refreshed(monkeypatch) -> None:
    monkeypatch.setenv("PRIMARY_TOKEN", "secret-token")
    calls = 0

    def request_get(_url: str, **_kwargs: object) -> _Response:
        nonlocal calls
        calls += 1
        return _Response({"items": [{"id": "space-1", "title": "First"}]})

    discovery = WebexSpaceDiscovery(request_get=request_get)  # type: ignore[arg-type]

    first = discovery.list_spaces(bot_id="primary")
    cached = discovery.list_spaces(bot_id="primary")
    refreshed = discovery.list_spaces(bot_id="primary", refresh=True)

    assert first.cache_hit is False
    assert cached.cache_hit is True
    assert refreshed.cache_hit is False
    assert calls == 2


def test_snapshot_is_scoped_by_bot_and_rotated_token(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PRIMARY_TOKEN", "test-token")
    monkeypatch.setenv("SECONDARY_TOKEN", "test-token")
    provider = Mock(side_effect=[_Response({"items": [{"id": room}]}) for room in ("one", "two", "three")])
    discovery = WebexSpaceDiscovery(request_get=provider)
    assert discovery.list_spaces(bot_id="primary").spaces[0]["id"] == "one"
    assert discovery.list_spaces(bot_id="secondary").spaces[0]["id"] == "two"
    monkeypatch.setenv("PRIMARY_TOKEN", "new-token")
    assert set(discovery.status()["bots"]) == {"secondary"}
    assert discovery.list_spaces(bot_id="primary").spaces[0]["id"] == "three"
    assert discovery.list_spaces(bot_id="secondary").cache_hit
    assert provider.call_count == 3


def test_disabling_cache_evicts_previous_snapshot(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PRIMARY_TOKEN", "test-token")
    provider = Mock(return_value=_Response({"items": []}))
    discovery = WebexSpaceDiscovery(request_get=provider)
    discovery.list_spaces(bot_id="primary")
    assert not discovery.list_spaces(bot_id="primary", cache_ttl_seconds=0).cache_hit
    assert discovery.status() == {"bots": {}, "last_errors": {}}
    assert not discovery.list_spaces(bot_id="primary").cache_hit
    assert provider.call_count == 3


def test_bad_cache_entry_is_reloaded_and_cache_timeout_is_reported(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PRIMARY_TOKEN", "test-token")
    cache = Mock(spec=ServerCache)
    cache.get_or_load.side_effect = [
        CacheResult([{}], "hit", 1),
        CacheResult([], "miss", 2),
        TimeoutError("cache loader busy"),
    ]
    discovery = WebexSpaceDiscovery(cache=cache)
    assert discovery.list_spaces(bot_id="primary").spaces == []
    cache.invalidate.assert_called_once()
    with pytest.raises(RuntimeError, match="discovery is busy"):
        discovery.list_spaces(bot_id="primary", refresh=True)
    assert discovery.status()["last_errors"]["primary"]


@pytest.mark.parametrize("partial", [
    _Response({"items": [{"id": "partial"}]}, next_url="https://webexapis.com/v1/rooms?after=1"),
    _Response({"items": []}, next_url="https://example.test/other"),
    _Response({"items": [{"id": "partial"}, {}]}),
    _Response({}),
    requests.HTTPError("provider unavailable"),
])
def test_failed_refresh_preserves_complete_snapshot(
    monkeypatch: pytest.MonkeyPatch, partial: _Response | requests.HTTPError
) -> None:
    monkeypatch.setenv("PRIMARY_TOKEN", "test-token")
    monkeypatch.setattr(webex_space_discovery, "MAX_WEBEX_PAGES", 1)
    provider = Mock(side_effect=[_Response({"items": [{"id": "complete"}]}), partial])
    discovery = WebexSpaceDiscovery(request_get=provider)
    first = discovery.list_spaces(bot_id="primary")
    with pytest.raises(requests.RequestException):
        discovery.list_spaces(bot_id="primary", refresh=True)
    cached = discovery.list_spaces(bot_id="primary")
    assert cached.cache_hit and cached.spaces == first.spaces
    status = discovery.status()
    assert status["bots"]["primary"] == {
        "spaces_indexed": 1, "fetched_at": first.fetched_at, "last_error": status["last_errors"]["primary"]
    }


@pytest.mark.integration
def test_complete_snapshot_survives_restart_with_redis(monkeypatch: pytest.MonkeyPatch) -> None:
    url = os.environ.get("CACHE_TEST_REDIS_URL")
    if not url:
        pytest.skip("Set CACHE_TEST_REDIS_URL to run cache integration tests")
    monkeypatch.setenv("CAIPE_CACHE_REDIS_URL", url)
    monkeypatch.setenv("PRIMARY_TOKEN", uuid4().hex)
    provider = Mock(side_effect=[
        _Response({"items": [{"id": "two"}]}, next_url="https://webexapis.com/v1/rooms?after=1"),
        _Response({"items": [{"id": "one"}]}),
        _Response({"items": []}),
    ])
    first = WebexSpaceDiscovery(request_get=provider).list_spaces(bot_id="primary")
    restarted = WebexSpaceDiscovery(request_get=provider)
    assert restarted.status()["bots"] == {}
    cached = restarted.list_spaces(bot_id="primary")
    assert restarted.status()["bots"]["primary"]["spaces_indexed"] == 2
    assert cached.cache_hit and cached.fetched_at == first.fetched_at
    assert [space["id"] for space in cached.spaces] == ["one", "two"]
    assert provider.call_count == 2
    restarted.list_spaces(bot_id="primary", cache_ttl_seconds=0)
    fresh = WebexSpaceDiscovery(request_get=Mock(return_value=_Response({"items": []})))
    assert not fresh.list_spaces(bot_id="primary", cache_ttl_seconds=5).cache_hit


def test_space_inspection_counts_provider_memberships(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("PRIMARY_TOKEN", "test-token")
    calls: list[str] = []

    def request_get(url: str, **_kwargs: object) -> _Response:
        calls.append(url)
        if "/v1/rooms" in url:
            return _Response(
                {
                    "items": [
                        {"id": "space-1", "title": "Example Space", "type": "group"},
                    ]
                }
            )
        return _Response({"items": [{"id": "membership-1"}, {"id": "membership-2"}]})

    discovery = WebexSpaceDiscovery(request_get=request_get)  # type: ignore[arg-type]

    inspected = discovery.inspect_space(bot_id="primary", space_id="space-1")

    assert inspected == {
        "bot_id": "primary",
        "space_id": "space-1",
        "space_name": "Example Space",
        "member_count": 2,
    }
    assert len(calls) == 2
    assert "/v1/memberships?" in calls[1]
