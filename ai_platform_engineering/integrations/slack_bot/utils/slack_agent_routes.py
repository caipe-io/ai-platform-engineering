"""Optional Mongo-backed Slack channel agent routes.

Static Slack bot config remains the default route source. This resolver is
enabled only when operators opt in while the UI-managed route feature stabilizes.
"""

from __future__ import annotations

import logging
import os
import time
from datetime import datetime, timezone
from typing import Any, Callable, Literal, Optional

import requests
from pymongo import MongoClient
from pymongo.collection import Collection
from pymongo.errors import PyMongoError
from pydantic import ValidationError

from .bff_client import bff_headers, keycloak_bot_token, resolve_bff_base_url
from .config_models import (
    AgentBinding,
    BotsConfig,
    EscalationConfig,
    ExecutionIdentity,
    UsersConfig,
    get_escalation_config,
)

logger = logging.getLogger("caipe.slack_bot.slack_agent_routes")
DEFAULT_OPENFGA_HTTP = "http://openfga:8080"

SlackAgentRouteMode = Literal["config", "db_prefer", "db_only"]
CollectionFactory = Callable[[], Optional[Collection[Any]]]
AuditEventWriter = Callable[[dict[str, Any]], None]
OpenFgaAgentIdsFactory = Callable[[str, str], list[str]]


class DatabaseAgentBinding(AgentBinding):
    """A channel-agent binding with owner-managed route metadata."""

    feedback_suggestions: bool = False
    channel_instructions: str = ""


class SlackThreadRouteError(RuntimeError):
    """The bot could not establish the identity of an existing Slack thread."""


def _bff_thread_owner(*, workspace_id: str, channel_id: str, thread_ts: str) -> str | None:
    """Resolve a thread through the connector's lookup-only endpoint."""
    base_url = resolve_bff_base_url(os.environ.get("CAIPE_API_URL") or None)
    token = keycloak_bot_token() if base_url else None
    if not token:
        raise SlackThreadRouteError("Slack thread owner lookup is unavailable")
    try:
        response = requests.post(
            f"{base_url}/api/integrations/slack/thread-owner",
            headers=bff_headers(bearer_token=token, json_body=True),
            json={"workspaceId": workspace_id, "channelId": channel_id, "threadTs": thread_ts},
            timeout=5,
            allow_redirects=False,
        )
        response.raise_for_status()
        if response.status_code != 200:
            raise SlackThreadRouteError("Slack thread owner lookup returned an unexpected status")
        payload = response.json()
    except (requests.RequestException, ValueError) as exc:
        raise SlackThreadRouteError("Slack thread owner lookup failed") from exc

    data = payload.get("data") if isinstance(payload, dict) and payload.get("success") is True else None
    if not isinstance(data, dict) or "agentId" not in data:
        raise SlackThreadRouteError("Slack thread owner lookup returned an invalid response")
    owner = data["agentId"]
    if owner is not None and (not isinstance(owner, str) or not owner.strip()):
        raise SlackThreadRouteError("Slack thread owner lookup returned an invalid agent")
    return owner


def slack_agent_route_mode() -> SlackAgentRouteMode:
    """Return how Slack should source channel agent routes.

    Modes:
    - ``config``: use static YAML/env config only. This is the default.
    - ``db_prefer``: use active Mongo routes when present, otherwise fall back to config.
    - ``db_only``: use active Mongo routes only.

    ``SLACK_AGENT_ROUTES_ENABLED=true`` is accepted as an early rollout alias for
    ``db_prefer``.
    """

    explicit = os.environ.get("SLACK_AGENT_ROUTES_MODE", "").strip().lower()
    if explicit in {"config", "db_prefer", "db_only"}:
        return explicit  # type: ignore[return-value]
    if os.environ.get("SLACK_AGENT_ROUTES_ENABLED", "false").lower() == "true":
        return "db_prefer"
    return "config"


def slack_workspace_ref(team_id: Optional[str] = None) -> str:
    """Return the canonical workspace reference used by Slack ReBAC.

    Deployments may configure a human-readable alias (for example, ``CAIPE``)
    that becomes the stable workspace namespace for UI-managed Slack channel
    routes and OpenFGA subjects. Slack's incoming ``team_id`` remains useful
    runtime metadata, but policy lookups use the alias when it is configured.
    """

    alias = os.environ.get("SLACK_WORKSPACE_ALIAS", "").strip()
    if alias:
        return alias
    if team_id and team_id.strip():
        return team_id.strip()
    fallback = os.environ.get("SLACK_WORKSPACE_ID", "").strip()
    return fallback or "unknown"


class SlackAgentRouteResolver:
    """Load OpenFGA-backed Slack agent routes with optional Mongo metadata."""

    def __init__(
        self,
        *,
        ttl_seconds: Optional[int] = None,
        collection_factory: Optional[CollectionFactory] = None,
        audit_event_writer: Optional[AuditEventWriter] = None,
        openfga_agent_ids_factory: Optional[OpenFgaAgentIdsFactory] = None,
    ) -> None:
        self._ttl = ttl_seconds if ttl_seconds is not None else _ttl_from_env()
        self._collection_factory = collection_factory
        self._audit_event_writer = audit_event_writer
        self._openfga_agent_ids_factory = openfga_agent_ids_factory
        self._client: Optional[MongoClient] = None
        self._db_name = os.environ.get("MONGODB_DATABASE", "caipe")
        self._cache: dict[tuple[str, str], tuple[list[dict[str, Any]], float]] = {}
        self._last_errors: dict[tuple[str, str], str] = {}

    def _get_client(self) -> Optional[MongoClient]:
        uri = os.environ.get("MONGODB_URI", "").strip()
        if not uri:
            return None
        if self._client is None:
            try:
                self._client = MongoClient(
                    uri,
                    serverSelectionTimeoutMS=5000,
                    retryWrites=False,
                )
            except PyMongoError as exc:
                logger.warning("SlackAgentRouteResolver: MongoDB client init failed: %s", exc)
                return None
        return self._client

    def _get_collection(self) -> Optional[Collection[Any]]:
        if self._collection_factory is not None:
            return self._collection_factory()

        client = self._get_client()
        if client is None:
            return None
        return client[self._db_name]["slack_channel_agent_routes"]

    def _write_audit_event(self, event: dict[str, Any]) -> None:
        if self._audit_event_writer is not None:
            self._audit_event_writer(event)
            return
        if os.environ.get("AUDIT_LOG_BACKEND", "service").strip().lower() != "service":
            return
        service_url = os.environ.get("AUDIT_SERVICE_URL", "").strip().rstrip("/")
        if not service_url:
            return
        try:
            requests.post(
                f"{service_url}/v1/audit/events",
                headers={"Content-Type": "application/json"},
                json={"events": [event]},
                timeout=1,
            ).raise_for_status()
        except requests.RequestException as exc:
            logger.warning("SlackAgentRouteResolver: failed to write runtime audit event: %s", exc)

    def _record_runtime_error(
        self,
        *,
        workspace_id: str,
        channel_id: str,
        reason_code: str,
        action: str,
        message: str,
    ) -> None:
        self._write_audit_event(
            {
                "type": "slack_runtime",
                "component": "slack_bot",
                "source": "slack",
                "outcome": "error",
                "action": action,
                "reason_code": reason_code,
                "resource_ref": f"slack_channel:{slack_workspace_ref(workspace_id)}--{channel_id}",
                "message": message,
                "ts": datetime.now(timezone.utc).isoformat(),
            }
        )

    def _load_routes(self, workspace_id: str, channel_id: str) -> list[dict[str, Any]]:
        agent_ids = self._load_openfga_agent_ids(workspace_id, channel_id)
        if agent_ids is None:
            return []
        exact_grant = bool(agent_ids) and workspace_id != "unknown"
        if not agent_ids and workspace_id != "unknown":
            agent_ids = self._load_openfga_agent_ids("unknown", channel_id)
            if agent_ids is None:
                return []
        if not agent_ids:
            return []

        collection = self._get_collection()
        if collection is None:
            return [_default_route(agent_id) for agent_id in agent_ids]

        try:
            routes = self._query_routes(collection, workspace_id, channel_id)
            if not routes and workspace_id != "unknown":
                routes = self._query_routes(collection, "unknown", channel_id)
            # Legacy lookup fallback can route messages but cannot activate scoped feedback or guidance.
            routes = [
                route if exact_grant and route.get("workspace_id") == workspace_id and route.get("channel_id") == channel_id
                else {key: value for key, value in route.items() if key not in {"feedback_suggestions", "channel_instructions"}}
                for route in routes
            ]
            return _merge_openfga_agents_with_route_metadata(agent_ids, routes)
        except PyMongoError as exc:
            logger.warning("SlackAgentRouteResolver: route query failed: %s", exc)
            return [_default_route(agent_id) for agent_id in agent_ids]

    def _load_openfga_agent_ids(self, workspace_id: str, channel_id: str) -> list[str] | None:
        if self._openfga_agent_ids_factory is not None:
            return self._openfga_agent_ids_factory(workspace_id, channel_id)

        base_url = (os.environ.get("OPENFGA_HTTP", "").strip() or DEFAULT_OPENFGA_HTTP).rstrip("/")

        try:
            store_id = _openfga_store_id(base_url)
            workspace_ref = slack_workspace_ref(workspace_id)
            channel_subject = f"slack_channel:{workspace_ref}--{channel_id}"
            agent_ids: list[str] = []
            seen: set[str] = set()
            continuation_token: str | None = None
            while True:
                body: dict[str, Any] = {
                    "page_size": 100,
                    "tuple_key": {"user": channel_subject, "relation": "user", "object": "agent:"},
                }
                if continuation_token:
                    body["continuation_token"] = continuation_token
                response = requests.post(
                    f"{base_url}/stores/{store_id}/read",
                    headers={"Content-Type": "application/json"},
                    json=body,
                    timeout=5,
                )
                response.raise_for_status()
                payload = response.json()
                for agent_id in _agent_ids_from_openfga_read(payload, channel_subject):
                    if agent_id not in seen:
                        seen.add(agent_id)
                        agent_ids.append(agent_id)
                continuation_token = payload.get("continuation_token") or None
                if not continuation_token:
                    self._last_errors.pop((workspace_id, channel_id), None)
                    return agent_ids
        except requests.RequestException as exc:
            logger.warning("SlackAgentRouteResolver: OpenFGA tuple read failed: %s", exc)
            self._last_errors[(workspace_id, channel_id)] = str(exc)
            self._record_runtime_error(
                workspace_id=workspace_id,
                channel_id=channel_id,
                action="slack.route.openfga_read",
                reason_code="OPENFGA_READ_FAILED",
                message=str(exc),
            )
            return None

    def last_error(self, workspace_id: str, channel_id: str) -> str | None:
        """Return the latest route-loading error for a channel, if any."""

        return self._last_errors.get((workspace_id, channel_id))

    def _query_routes(
        self,
        collection: Collection[Any],
        workspace_id: str,
        channel_id: str,
    ) -> list[dict[str, Any]]:
        cursor = collection.find(
            {
                "workspace_id": workspace_id,
                "channel_id": channel_id,
                "status": "active",
                "enabled": {"$ne": False},
            }
        ).sort([("priority", 1), ("agent_id", 1)])
        if hasattr(cursor, "to_list"):
            return list(cursor.to_list())  # type: ignore[no-any-return, operator]
        return list(cursor)

    def _cached_routes(self, workspace_id: str, channel_id: str) -> list[dict[str, Any]]:
        now = time.monotonic()
        key = (workspace_id, channel_id)
        cached = self._cache.get(key)
        if cached and now - cached[1] < self._ttl:
            return cached[0]

        routes = self._load_routes(workspace_id, channel_id)
        self._cache[key] = (routes, now)
        return routes

    def match_routes(
        self,
        *,
        workspace_id: str,
        channel_id: str,
        is_bot: bool,
        bot_username: Optional[str] = None,
        user_id: Optional[str] = None,
        listen: Optional[str] = None,
    ) -> list[AgentBinding]:
        """Return active DB route matches as ``AgentBinding`` objects."""

        matches: list[AgentBinding] = []
        for route in self._cached_routes(workspace_id, channel_id):
            binding = _route_to_agent_binding(route)
            if binding is None:
                continue
            if is_bot:
                if _side_matches(binding.bots, listen, bot_username, "bot_list"):
                    matches.append(binding)
            elif _side_matches(binding.users, listen, user_id, "user_list"):
                matches.append(binding)
        return matches

    def escalation_for(
        self,
        *,
        workspace_id: str,
        channel_id: str,
        agent_id: str,
    ) -> EscalationConfig | None:
        """Return the escalation config for a DB-backed channel/agent route.

        Channel escalation lives on the agent route just like in static YAML
        config. The escalation/feedback action handlers read static config
        first; this lets them fall back to DB routes so "Get help" works for
        channels configured entirely through the admin UI.
        """

        if not agent_id:
            return None
        binding = self.binding_for(workspace_id=workspace_id, channel_id=channel_id, agent_id=agent_id)
        return get_escalation_config(binding) if binding else None

    def binding_for(self, *, workspace_id: str, channel_id: str, agent_id: str) -> DatabaseAgentBinding | None:
        """Find the active binding for a known agent in the channel."""
        for route in self._cached_routes(workspace_id, channel_id):
            if route.get("agent_id") == agent_id:
                return _route_to_agent_binding(route)
        return None

    def thread_owner_for(self, *, workspace_id: str, channel_id: str, thread_ts: str) -> str | None:
        """Read the thread's agent before minting any route execution token."""
        client = self._get_client()
        if client is None:
            return _bff_thread_owner(workspace_id=workspace_id, channel_id=channel_id, thread_ts=thread_ts)
        try:
            # The conversation API looks up this same key during idempotent admission.
            conversation = client[self._db_name]["conversations"].find_one(
                {"idempotency_key": thread_ts},
                {"client_type": 1, "deleted_at": 1, "source": 1, "metadata": 1, "participants": 1},
            )
        except PyMongoError as exc:
            logger.warning("Slack conversation database lookup failed (type=%s)", type(exc).__name__)
            return _bff_thread_owner(workspace_id=workspace_id, channel_id=channel_id, thread_ts=thread_ts)
        if not conversation:
            return None

        metadata = conversation.get("metadata") or {}
        if (
            conversation.get("client_type") != "slack"
            or conversation.get("deleted_at") is not None
            or conversation.get("source") == "autonomous"
            or metadata.get("channel_type") == "dm"
            or metadata.get("channel_id") != channel_id
            or metadata.get("thread_ts") != thread_ts
            or metadata.get("workspace_id", workspace_id) != workspace_id
        ):
            raise SlackThreadRouteError("Slack conversation does not match the thread scope")

        participant = next(
            (entry.get("id") for entry in conversation.get("participants", []) if entry.get("type") == "agent"),
            None,
        )
        recorded_owner = metadata.get("thread_owner_agent_id")
        if not isinstance(participant, str) or not participant.strip() or (recorded_owner and participant != recorded_owner):
            raise SlackThreadRouteError("Slack conversation has no consistent agent owner")
        return participant

    def explain_no_route_match(
        self,
        *,
        workspace_id: str,
        channel_id: str,
        is_bot: bool,
        bot_username: Optional[str] = None,
        user_id: Optional[str] = None,
        listen: Optional[str] = None,
        app_name: str = "CAIPE",
        route_required: bool = False,
    ) -> str | None:
        """Return a user-facing explanation when a routed Slack message has no match."""

        if self.last_error(workspace_id, channel_id):
            return (
                f"{app_name} could not read Slack routing relationships from OpenFGA, "
                "so I cannot safely dispatch this message. Please try again shortly "
                "or ask an admin to check Slack Runtime Diagnostics."
            )

        candidates = self.match_routes(
            workspace_id=workspace_id,
            channel_id=channel_id,
            is_bot=is_bot,
            bot_username=bot_username,
            user_id=user_id,
            listen=None,
        )
        if self.last_error(workspace_id, channel_id):
            return (
                f"{app_name} could not read Slack routing relationships from OpenFGA, "
                "so I cannot safely dispatch this message. Please try again shortly "
                "or ask an admin to check Slack Runtime Diagnostics."
            )
        if candidates and listen == "message":
            return (
                f"This Slack channel has {app_name} agent routes, but none are configured "
                f"to listen to plain channel messages. Mention @{app_name}, or set the route "
                "Listen mode to `message` or `all` in Admin > OpenFGA ReBAC > Slack Channels."
            )
        if candidates and listen == "mention":
            return (
                f"This Slack channel has {app_name} agent routes, but none are configured "
                "to listen to mentions. Set the route Listen mode to `mention` or `all` "
                "in Admin > OpenFGA ReBAC > Slack Channels."
            )
        if route_required:
            return (
                "No OpenFGA channel-agent association is configured for this Slack channel. "
                "Ask an admin to add one in Admin > OpenFGA ReBAC > Slack Channels."
            )
        return None

    def invalidate(self, workspace_id: str, channel_id: str) -> None:
        """Drop cached routes for a channel."""

        self._cache.pop((workspace_id, channel_id), None)

    def invalidate_all(self) -> None:
        """Drop all cached Slack route decisions."""

        self._cache.clear()

    def cache_status(self) -> dict[str, Any]:
        """Return route-cache status for admin diagnostics."""

        return {
            "ttl_seconds": self._ttl,
            "cache_size": len(self._cache),
            "cached_channels": [f"{workspace_id}/{channel_id}" for workspace_id, channel_id in self._cache],
            "last_errors": {
                f"{workspace_id}/{channel_id}": error
                for (workspace_id, channel_id), error in self._last_errors.items()
            },
        }


def _ttl_from_env() -> int:
    try:
        return max(0, int(os.environ.get("SLACK_AGENT_ROUTES_TTL_SECONDS", "60")))
    except ValueError:
        return 60


def _openfga_store_id(base_url: str) -> str:
    explicit = os.environ.get("OPENFGA_STORE_ID", "").strip()
    if explicit:
        return explicit

    store_name = os.environ.get("OPENFGA_STORE_NAME", "caipe-openfga").strip()
    response = requests.get(f"{base_url}/stores", headers={"Content-Type": "application/json"}, timeout=5)
    response.raise_for_status()
    for store in response.json().get("stores", []):
        if store.get("name") == store_name and store.get("id"):
            return str(store["id"])
    raise requests.RequestException(f"OpenFGA store {store_name!r} was not found")


def _agent_ids_from_openfga_read(payload: dict[str, Any], channel_subject: str) -> list[str]:
    agent_ids: list[str] = []
    seen: set[str] = set()
    for tuple_row in payload.get("tuples", []):
        key = tuple_row.get("key") if isinstance(tuple_row, dict) else None
        if not isinstance(key, dict):
            continue
        if key.get("user") != channel_subject or key.get("relation") != "user":
            continue
        object_id = key.get("object") if isinstance(key, dict) else None
        if not isinstance(object_id, str) or not object_id.startswith("agent:"):
            continue
        agent_id = object_id.removeprefix("agent:").strip()
        if agent_id and agent_id not in seen:
            seen.add(agent_id)
            agent_ids.append(agent_id)
    return agent_ids


def _default_route(agent_id: str) -> dict[str, Any]:
    return {
        "agent_id": agent_id,
        "enabled": True,
        "priority": 100,
        "status": "active",
        "users": {"enabled": True, "listen": "mention"},
    }


def _merge_openfga_agents_with_route_metadata(
    agent_ids: list[str],
    routes: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    metadata_by_agent_id = {
        route["agent_id"]: route
        for route in routes
        if isinstance(route.get("agent_id"), str) and route["agent_id"] in agent_ids
    }
    merged = [metadata_by_agent_id.get(agent_id, _default_route(agent_id)) for agent_id in agent_ids]
    return sorted(merged, key=lambda route: (route.get("priority", 100), route.get("agent_id", "")))


def _side_matches(
    side: UsersConfig | BotsConfig | None,
    listen: Optional[str],
    actor_id: Optional[str],
    list_field: Literal["user_list", "bot_list"],
) -> bool:
    if side is None or not side.enabled:
        return False
    if listen and side.listen not in ("all", listen):
        return False
    allowed_ids = getattr(side, list_field, None)
    if allowed_ids is not None and actor_id not in allowed_ids:
        return False
    return True


def _route_to_agent_binding(route: dict[str, Any]) -> DatabaseAgentBinding | None:
    agent_id = route.get("agent_id")
    if not isinstance(agent_id, str) or not agent_id.strip():
        return None

    try:
        # Build execution_identity from the Mongo route doc when present.
        # Omitted / None / unexpected values all fall back to the default
        # ExecutionIdentity (mode="obo_user") — preserving backward compat.
        exec_id_raw = route.get("execution_identity")
        execution_identity: ExecutionIdentity
        if isinstance(exec_id_raw, dict):
            try:
                execution_identity = ExecutionIdentity(**exec_id_raw)
            except (ValidationError, TypeError):
                logger.warning(
                    "SlackAgentRouteResolver: invalid execution_identity for agent=%s; "
                    "defaulting to obo_user",
                    agent_id,
                )
                execution_identity = ExecutionIdentity()
        else:
            execution_identity = ExecutionIdentity()

        scoped = execution_identity.mode == "service_account"
        instructions = route.get("channel_instructions")
        return DatabaseAgentBinding(
            agent_id=agent_id.strip(),
            users=UsersConfig(**route["users"]) if isinstance(route.get("users"), dict) else None,
            bots=BotsConfig(**route["bots"]) if isinstance(route.get("bots"), dict) else None,
            escalation=(
                EscalationConfig(**route["escalation"])
                if isinstance(route.get("escalation"), dict)
                else None
            ),
            execution_identity=execution_identity,
            feedback_suggestions=scoped and route.get("feedback_suggestions") is True,
            channel_instructions=instructions.strip() if scoped and isinstance(instructions, str) else "",
        )
    except ValidationError as exc:
        logger.warning("SlackAgentRouteResolver: invalid route for agent=%s: %s", agent_id, exc)
        return None


_default_resolver: Optional[SlackAgentRouteResolver] = None


def get_slack_agent_route_resolver() -> SlackAgentRouteResolver:
    """Return the process-wide Slack route resolver."""

    global _default_resolver
    if _default_resolver is None:
        _default_resolver = SlackAgentRouteResolver()
    return _default_resolver


def service_account_channel_route(workspace_id: str, channel_id: str, agent_id: str) -> DatabaseAgentBinding | None:
    """Resolve the named account binding for a public or private channel."""
    if not channel_id.startswith(("C", "G")) or not agent_id or slack_agent_route_mode() == "config":
        return None
    binding = get_slack_agent_route_resolver().binding_for(
        workspace_id=workspace_id, channel_id=channel_id, agent_id=agent_id,
    )
    return binding if binding and binding.execution_identity.mode == "service_account" else None
