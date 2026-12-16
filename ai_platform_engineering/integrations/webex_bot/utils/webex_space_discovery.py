"""Bot-token-owned Webex space discovery for the internal admin API."""

from __future__ import annotations

import os
from dataclasses import dataclass
from hashlib import sha256
from typing import Any, Callable
from urllib.parse import urlencode, urlparse

import requests

from ai_platform_engineering.integrations.slack_bot.utils.cache import (
    CacheLeaseLostError,
    CachePolicy,
    ServerCache,
)

from .webex_bot_catalog import configured_webex_bot, configured_webex_bots
from .webex_ids import canonicalize_webex_space_id

DEFAULT_CACHE_TTL_SECONDS = 3600
MAX_CACHE_TTL_SECONDS = 86400
MAX_WEBEX_PAGES = 50
MAX_PAGE_SIZE = 500

RequestGet = Callable[..., requests.Response]


@dataclass(frozen=True)
class WebexSpaceDiscoveryResult:
    spaces: list[dict[str, Any]]
    cache_hit: bool
    fetched_at: int


@dataclass(frozen=True)
class _IndexStatus:
    key: str
    spaces_indexed: int
    fetched_at: int


def _cache_key(bot_id: str, token: str) -> str:
    return sha256(f"{bot_id}:{token}".encode()).hexdigest()


def _cache_policy(ttl: int, refresh: bool = False) -> CachePolicy:
    return CachePolicy(
        namespace="webex:spaces",
        fresh_seconds=ttl,
        stale_seconds=ttl,
        force_refresh=refresh,
    )


def _valid_snapshot(value: object) -> bool:
    return isinstance(value, list) and all(
        isinstance(space, dict)
        and isinstance(space.get("id"), str)
        and isinstance(space.get("name"), str)
        and space.get("type") != "direct"
        for space in value
    )


class WebexSpaceDiscovery:
    """Discover and cache group spaces visible to one explicit bot."""

    def __init__(
        self, *, request_get: RequestGet = requests.get, cache: ServerCache | None = None
    ) -> None:
        self._request_get = request_get
        self._cache = cache or ServerCache()
        # Status polling must not warm a snapshot with a longer lifetime.
        self._indexed: dict[str, _IndexStatus] = {}
        self._last_errors: dict[str, tuple[str, str]] = {}

    def list_spaces(
        self,
        *,
        bot_id: str,
        refresh: bool = False,
        cache_ttl_seconds: int = DEFAULT_CACHE_TTL_SECONDS,
    ) -> WebexSpaceDiscoveryResult:
        bot = configured_webex_bot(bot_id)
        if bot is None:
            raise ValueError(f"Unknown Webex bot: {bot_id}")
        token = os.environ.get(bot.token_env, "").strip()
        if not token:
            raise RuntimeError(f'Webex bot "{bot.name}" is not configured')

        ttl = max(0, min(cache_ttl_seconds, MAX_CACHE_TTL_SECONDS))
        key = _cache_key(bot.id, token)
        policy = _cache_policy(ttl, refresh)

        def load() -> list[dict[str, Any]]:
            return self._fetch_all_rooms(token)

        try:
            result = self._cache.get_or_load(policy, key, load)
            if not _valid_snapshot(result.value):
                self._cache.invalidate(policy, key)
                result = self._cache.get_or_load(_cache_policy(ttl, refresh=True), key, load)
        except requests.RequestException as exc:
            self._last_errors[bot.id] = (key, str(exc))
            raise
        except (TimeoutError, CacheLeaseLostError) as exc:
            message = "Webex space discovery is busy. Try again shortly."
            self._last_errors[bot.id] = (key, message)
            raise RuntimeError(message) from exc
        if ttl == 0:
            self._cache.invalidate(policy, key)
            self._indexed.pop(bot.id, None)
        else:
            self._indexed[bot.id] = _IndexStatus(key, len(result.value), result.computed_at_ms)
        if result.state != "hit":
            self._last_errors.pop(bot.id, None)
        return WebexSpaceDiscoveryResult(
            spaces=[dict(space) for space in result.value],
            cache_hit=not refresh and result.state != "miss",
            fetched_at=result.computed_at_ms,
        )

    def status(self) -> dict[str, Any]:
        bots = {}
        errors = {}
        for bot in configured_webex_bots():
            token = os.environ.get(bot.token_env, "").strip()
            if not token:
                continue
            key = _cache_key(bot.id, token)
            error = self._last_errors.get(bot.id)
            if error and error[0] == key:
                errors[bot.id] = error[1]
            entry = self._indexed.get(bot.id)
            if entry and entry.key == key:
                bots[bot.id] = {
                    "spaces_indexed": entry.spaces_indexed,
                    "fetched_at": entry.fetched_at,
                    "last_error": errors.get(bot.id),
                }
        return {"bots": bots, "last_errors": errors}

    def inspect_space(self, *, bot_id: str, space_id: str) -> dict[str, Any]:
        """Verify bot membership and return provider-owned publication metadata."""

        canonical_id = canonicalize_webex_space_id(space_id)
        result = self.list_spaces(bot_id=bot_id)
        space = next(
            (
                candidate
                for candidate in result.spaces
                if str(candidate.get("id") or "") == canonical_id
            ),
            None,
        )
        if space is None:
            raise ValueError("The configured Webex bot is not a member of this space")
        bot = configured_webex_bot(bot_id)
        if bot is None:
            raise ValueError(f"Unknown Webex bot: {bot_id}")
        token = os.environ.get(bot.token_env, "").strip()
        if not token:
            raise RuntimeError(f'Webex bot "{bot.name}" is not configured')
        provider_room_id = str(space.get("webex_room_id") or space["id"])
        return {
            "bot_id": bot.id,
            "space_id": canonical_id,
            "space_name": str(space.get("name") or canonical_id),
            "member_count": self._fetch_room_member_count(token, provider_room_id),
        }

    def _fetch_all_rooms(self, token: str) -> list[dict[str, Any]]:
        spaces: list[dict[str, Any]] = []
        url: str | None = (
            "https://webexapis.com/v1/rooms?max=100&sortBy=lastactivity"
        )
        for _page in range(MAX_WEBEX_PAGES):
            if not url:
                break
            response = self._request_get(
                url,
                headers={"Authorization": f"Bearer {token}"},
                timeout=15,
            )
            response.raise_for_status()
            payload = response.json()
            items = payload.get("items") if isinstance(payload, dict) else None
            if not isinstance(items, list):
                raise requests.RequestException("Webex returned an invalid rooms response")
            for item in items:
                normalized = _normalize_room(item)
                if normalized is not None:
                    spaces.append(normalized)
            url = _next_page_url(response, payload)

        if url:
            raise requests.RequestException("Webex space discovery exceeds the page limit")
        spaces.sort(key=lambda space: str(space["name"]).casefold())
        return spaces

    def _fetch_room_member_count(self, token: str, room_id: str) -> int:
        member_count = 0
        url: str | None = "https://webexapis.com/v1/memberships?" + urlencode(
            {"roomId": room_id, "max": 1000}
        )
        for _page in range(MAX_WEBEX_PAGES):
            if not url:
                return member_count
            response = self._request_get(
                url,
                headers={"Authorization": f"Bearer {token}"},
                timeout=15,
            )
            response.raise_for_status()
            payload = response.json()
            items = payload.get("items", []) if isinstance(payload, dict) else []
            if not isinstance(items, list):
                raise RuntimeError("Webex returned an invalid memberships response")
            member_count += len(items)
            url = _next_page_url(response, payload)
        if url:
            raise RuntimeError("Webex space membership exceeds the inspection limit")
        return member_count


def _normalize_room(candidate: object) -> dict[str, Any] | None:
    if not isinstance(candidate, dict) or not str(candidate.get("id") or "").strip():
        raise requests.RequestException("Webex returned an invalid room")
    room_id = str(candidate["id"]).strip()
    room_type = str(candidate.get("type") or "group").strip().lower()
    if room_type == "direct":
        return None
    canonical_id = canonicalize_webex_space_id(room_id)
    return {
        "id": canonical_id,
        **({"webex_room_id": room_id} if canonical_id != room_id else {}),
        "name": str(candidate.get("title") or room_id).strip() or room_id,
        "type": room_type or "group",
        "is_locked": bool(candidate.get("isLocked")),
    }


def _next_page_url(response: requests.Response, payload: object) -> str | None:
    if "next" in response.links:
        next_link = response.links["next"].get("url")
    elif isinstance(payload, dict) and isinstance(payload.get("link"), list):
        for link in payload["link"]:
            if isinstance(link, dict) and str(link.get("rel") or "").lower() == "next":
                next_link = link.get("href")
                break
        else:
            return None
    else:
        return None
    if not isinstance(next_link, str):
        raise requests.RequestException("Webex returned an invalid pagination URL")
    parsed = urlparse(next_link)
    if parsed.scheme != "https" or parsed.hostname != "webexapis.com":
        raise requests.RequestException("Webex returned an unsafe pagination URL")
    return next_link
