"""Configuration settings for Autonomous Agents service."""

import json
from datetime import datetime
from functools import lru_cache
from math import isfinite
from typing import Annotated, Self

from pydantic import AliasChoices, Field, field_validator, model_validator
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict

SUPPORTED_WEBHOOK_PROVIDERS = ("github", "jira", "slack", "pagerduty")


def _parse_cors_string(raw: str | None) -> list[str]:
    """Parse ``CORS_ORIGINS`` / constructor value into a list of origins.

    Accepts: empty (no CORS), a JSON array string, or a comma-separated list.
    pydantic-settings must *not* bind this field as ``list[str]`` directly:
    an empty env var becomes ``""`` and the settings source calls
    ``json.loads("")`` before any field validator runs, which crashes startup.
    """
    if raw is None:
        return []
    s = str(raw).strip()
    if not s:
        return []
    if s.startswith("["):
        parsed = json.loads(s)
        if not isinstance(parsed, list):
            raise ValueError("CORS_ORIGINS JSON must be a JSON array of strings")
        return [str(x).strip() for x in parsed if str(x).strip()]
    return [origin.strip() for origin in s.split(",") if origin.strip()]


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        case_sensitive=False,
        extra="ignore",
        populate_by_name=True,
    )

    # Server
    host: str = "0.0.0.0"
    port: int = 8002
    debug: bool = False

    # LLM default for tasks that don't pin one (informational only; the
    # dynamic agent's own model config governs execution).
    llm_provider: str = "anthropic-claude"

    # Cron and interval tasks may not fire more frequently than this. Webhook
    # tasks are event-driven and deliberately exempt.
    minimum_schedule_interval_seconds: int = Field(default=1800, ge=1)
    max_active_tasks_per_owner: int = Field(default=50, ge=1)
    scheduler_migration_enabled: bool = False
    scheduler_migration_cutover_at: datetime | None = None
    scheduler_schedules_collection: str = "schedules"
    scheduler_one_off_runs_collection: str = "schedule_one_off_runs"
    scheduler_users_collection: str = "users"
    mongodb_delayed_runs_collection: str = "autonomous_delayed_runs"
    schedule_dispatch_concurrency: int = Field(default=5, ge=1)
    schedule_dispatch_batch_size: int = Field(default=100, ge=1)
    schedule_retry_backoff_seconds: int = Field(default=10, ge=1)

    @field_validator("scheduler_migration_cutover_at")
    @classmethod
    def validate_migration_cutover(cls, value: datetime | None) -> datetime | None:
        if value is not None and value.tzinfo is None:
            raise ValueError("SCHEDULER_MIGRATION_CUTOVER_AT must include a timezone")
        return value

    # Dynamic-agents runtime — the single execution backend for autonomous
    # tasks. Every task targets a dynamic_agent_id and runs through this
    # service (its tools / system prompt / model / middleware).
    dynamic_agents_url: str | None = None
    dynamic_agents_system_email: str = "autonomous@system"
    dynamic_agents_timeout_seconds: float = Field(default=300.0, gt=0)
    dynamic_agents_preflight_timeout_seconds: float = Field(
        default=10.0, gt=0
    )
    dynamic_agents_oauth2_token_url: str | None = None
    dynamic_agents_oauth2_client_id: str | None = None
    dynamic_agents_oauth2_client_secret: str | None = None
    dynamic_agents_oauth2_audience: str = "caipe-platform"
    dynamic_agents_oauth2_scope: str | None = None

    @field_validator(
        "dynamic_agents_timeout_seconds",
        "dynamic_agents_preflight_timeout_seconds",
    )
    @classmethod
    def _reject_nonfinite(cls, v: float) -> float:
        # Pydantic happily accepts inf/nan from env vars cast to float;
        # both would silently break httpx (timeout) -- inf disables it,
        # nan compares false against everything. Sign / non-negative
        # bounds are enforced separately by the per-field ``gt=0`` /
        # ``ge=0`` constraints — this validator is *only* responsible
        # for the finiteness check.
        if not isfinite(v):
            raise ValueError("must be a finite number")
        return v

    # Global fallback HMAC secret for incoming webhooks. When a webhook
    # task has no per-task ``secret`` configured the router falls back
    # to this value so operators can rotate or supply secrets via a
    # single env var (``WEBHOOK_SECRET``) without editing every task.
    # Per-task secrets always win when both are configured.
    webhook_secret: str | None = None

    # Per-task webhook secrets use the same envelope-encryption scheme as the
    # UI credential store (including UI-managed Webex OAuth secrets): a fresh
    # AES-256-GCM data key per write, wrapped by this AWS KMS CMK. When the CMK
    # is unset, tasks without per-task secrets still work, but persisting or
    # reading a per-task secret fails closed instead of writing plaintext.
    credential_kms_cmk_id: str | None = None
    credential_kms_region: str | None = None

    # IMP-07 — webhook replay protection.
    #
    # When > 0, signed webhooks must additionally carry an
    # ``X-Webhook-Timestamp`` header (Unix seconds, integer or float)
    # and the HMAC signature is computed over ``f"{timestamp}.{body}"``
    # rather than just ``body``. Requests whose timestamp is older
    # than ``webhook_replay_window_seconds`` (or in the future by more
    # than the same window, to allow modest clock skew) are rejected.
    #
    # Disabled by default (= 0) so existing GitHub-style senders that
    # only sign the body keep working. Operators flip this to e.g.
    # ``300`` (5 min) once their senders are updated to include the
    # timestamp header. See README.md for the signing contract.
    webhook_replay_window_seconds: int = Field(default=0, ge=0)

    # Application-level webhook overload protection. Each webhook task is a
    # FIFO with exactly one active run. Queue item/byte ceilings bound memory;
    # separate owner/global execution limits allow safe parallelism across
    # different webhooks. Edge/WAF limiting remains the first DDoS boundary.
    webhook_max_payload_bytes: int = Field(default=1_048_576, ge=1)
    webhook_max_pending_per_task: int = Field(default=100, ge=1)
    webhook_max_pending_per_owner: int = Field(default=500, ge=1)
    webhook_max_pending_global: int = Field(default=5_000, ge=1)
    webhook_max_pending_payload_bytes_global: int = Field(
        default=67_108_864, ge=1
    )
    webhook_max_concurrent_per_owner: int = Field(default=20, ge=1)
    webhook_max_concurrent_global: int = Field(default=100, ge=1)

    # Path to the YAML file describing webhook provider adapters
    # (signature header, scheme, algorithm, payload template, etc.).
    # ``None`` (the default) means use the bundled
    # ``autonomous_agents/webhook_providers.yaml`` shipped with the
    # package. A custom file fully replaces the bundled adapter definitions,
    # but does not expand the four task providers supported by the API/UI.
    # Include every enabled provider when overriding this file.
    webhook_providers_file: str | None = None

    # Deployment allowlist for webhook providers offered by the UI and accepted
    # by task/webhook routes. Provider adapter configuration remains separate:
    # an adapter existing in YAML does not make it supported or user-selectable.
    enabled_webhook_providers: list[str] = Field(
        default_factory=lambda: list(SUPPORTED_WEBHOOK_PROVIDERS)
    )

    @field_validator("enabled_webhook_providers")
    @classmethod
    def validate_enabled_webhook_providers(cls, values: list[str]) -> list[str]:
        normalized = list(dict.fromkeys(value.strip().lower() for value in values))
        if not normalized:
            raise ValueError("ENABLED_WEBHOOK_PROVIDERS must enable at least one provider")
        unknown = [
            value for value in normalized if value not in SUPPORTED_WEBHOOK_PROVIDERS
        ]
        if unknown:
            raise ValueError(
                "ENABLED_WEBHOOK_PROVIDERS contains unsupported providers: "
                + ", ".join(unknown)
            )
        return normalized

    # NoDecode keeps empty and comma-separated environment values available to
    # the validator instead of applying JSON decoding in the settings source.
    cors_origins: Annotated[list[str], NoDecode] = Field(
        default_factory=list,
        validation_alias=AliasChoices(
            "cors_origins_raw",
            "CORS_ORIGINS",
            "AUTONOMOUS_CORS_ORIGINS",
        ),
    )
    @field_validator("cors_origins", mode="before")
    @classmethod
    def _parse_cors_origins(cls, value: str | list[str] | None) -> list[str]:
        if isinstance(value, list):
            return [str(origin).strip() for origin in value if str(origin).strip()]
        return _parse_cors_string(value)

    @field_validator("cors_origins")
    @classmethod
    def _reject_wildcard_cors_origin(cls, value: list[str]) -> list[str]:
        if any(origin.strip() == "*" for origin in value):
            raise ValueError(
                "cors_origins=['*'] is unsafe with allow_credentials=True; "
                "list each allowed origin explicitly (e.g. "
                "['http://localhost:3000','https://app.example.com'])"
            )
        return value

    # Connection for MongoDB
    mongodb_uri: str | None = None
    mongodb_database: str | None = None

    # MongoDB collections
    mongodb_collection: str = "autonomous_runs"
    mongodb_tasks_collection: str = "autonomous_tasks"
    mongodb_trigger_instances_collection: str = "trigger_instances"

    # Connect-retry knobs for MongoDB at startup
    mongodb_connect_max_attempts: int = Field(default=3, ge=1)
    mongodb_connect_retry_delay_seconds: float = Field(default=2.0, gt=0)

    # MongoDB collection mapping a Webex messageId to the (task_id,
    # run_id) that produced it. Populated best-effort by the scheduler
    # after every successful run that called the Webex ``post_message``
    # tool, and consumed by the inbound Webex bot bridge so an in-thread
    # reply can be routed back as a follow-up to the originating task.
    # Empty / unused when no Webex bot is deployed -- safe to leave at
    # the default.
    mongodb_webex_thread_map_collection: str = "webex_thread_map"

    # TTL (in days) for entries in ``webex_thread_map``. Threads that
    # haven't been touched in this window are auto-expired by Mongo so
    # the collection doesn't grow unbounded. Defaults to 30 days --
    # plenty of time for an operator to follow up on a flagged issue,
    # short enough that abandoned threads don't pile up.
    webex_thread_map_ttl_days: int = Field(default=30, ge=1)

    # TTL (in days) for entries in ``trigger_instances``. Most
    # webhook senders give up retrying within minutes; a week is
    # comfortably long for forensics ("did this delivery arrive?")
    # without growing the collection forever. Bump higher only if
    # operators actively rely on the audit trail for older
    # deliveries.
    trigger_instance_ttl_days: int = Field(default=7, ge=1)

    # IMP-13 — chat history publishing.
    #
    # When enabled, the scheduler writes each completed run as a
    # tagged conversation (``source: "autonomous"``) into the UI's
    # ``conversations`` + ``messages`` collections so operators can
    # see autonomous activity in the existing chat sidebar.
    #
    # Off by default: the UI's chat schema is owned by another
    # package, and writing into it is a cross-package contract that
    # an operator should opt into deliberately. When off, no Mongo
    # connection is opened against the chat database at all.
    chat_history_publish_enabled: bool = False

    # Owner email stamped on every autonomous-origin conversation /
    # message. The UI's chat list query filters by ``owner_id``,
    # ``sharing.shared_with``, etc.; the autonomous-only filter chip
    # bypasses that filter, so this address is mainly an audit-trail
    # marker rather than a real ACL anchor. Pick something clearly
    # synthetic so humans don't mistake it for a colleague.
    chat_history_owner_email: str = "autonomous@system"

    # Optional override for the database that holds the UI chat
    # collections. Defaults to ``mongodb_database`` so single-DB
    # deployments need no extra config; operators with a separate
    # logical DB for UI chat data can point this elsewhere without
    # affecting run-history persistence.
    chat_history_database: str | None = None

    # Collection names mirror the UI defaults from
    # ``ui/src/lib/mongodb.ts``. Exposed as settings so a CAIPE
    # deployment that has renamed them (rare) doesn't have to fork
    # this code to keep publishing working.
    chat_history_conversations_collection: str = "conversations"
    chat_history_messages_collection: str = "messages"

    # ------------------------------------------------------------------
    # Webex inbound
    # ------------------------------------------------------------------
    # When ``webex_bot_token`` is set, the lifespan registers an
    # idempotent ``messages.created`` webhook against Webex pointing at
    # this service's ``/api/v1/hooks/webex/events`` route, and that
    # route is live. When unset, the route returns 503 and no Webex
    # API call is ever made -- the feature is fully dormant.
    #
    # Why ``str | None`` (not ``str = ""``): the route uses ``token is
    # None`` as the on/off discriminator. An empty string would be
    # ambiguous (operator typo vs deliberately-off) and pydantic-settings
    # parses ``WEBEX_BOT_TOKEN=`` to ``""`` rather than ``None``. The
    # ``_validate_webex_config`` validator below converts blanks to
    # ``None`` so both shapes mean the same thing.
    webex_bot_token: str | None = None
    # HMAC-SHA1 secret Webex signs every event with. Strongly
    # recommended whenever ``webex_bot_token`` is set; we log a
    # warning at startup if it isn't (see ``_validate_webex_config``).
    webex_webhook_secret: str | None = None
    # Externally-reachable base URL of THIS service. Webex POSTs to
    # ``<public_url>/api/v1/hooks/webex/events``. In dev, an ngrok /
    # cloudflared tunnel; in prod, the real hostname. Localhost does
    # NOT work -- Webex's webhook delivery comes from their cloud.
    webex_bot_public_url: str | None = None
    # Webex REST API base. Overridable for testing / future tenant
    # migrations. Trailing slash is stripped by the client.
    webex_api_base: str = "https://webexapis.com/v1"
    # HTTP timeout for outbound calls to Webex (``get_me`` /
    # ``get_message`` / ``/webhooks`` reconciliation).
    webex_http_timeout_seconds: float = Field(default=15.0, gt=0)

    @model_validator(mode="after")
    def _validate_webex_config(self) -> Self:
        """Fail-fast on partial Webex configuration.

        ``webex_bot_token`` is the on/off switch. When it's set we
        REQUIRE ``webex_bot_public_url`` -- otherwise the lifespan would
        try to register a Webex webhook with target URL
        ``"None/api/v1/hooks/webex/events"`` and emit a useless 4xx into
        Webex's webhook dashboard. ``webex_webhook_secret`` is strongly
        recommended but stays optional to keep parity with the legacy
        bot's "unsigned dev mode" -- we emit a runtime warning instead.

        Blank strings collapse to ``None`` so ``WEBEX_BOT_TOKEN=`` in
        ``.env`` (a common way to disable a feature) does the right
        thing rather than falling into the "token set but URL absent"
        validation error.
        """
        if self.webex_bot_token == "":
            self.webex_bot_token = None
        if self.webex_webhook_secret == "":
            self.webex_webhook_secret = None
        if self.webex_bot_public_url == "":
            self.webex_bot_public_url = None

        if self.webex_bot_token is not None and not self.webex_bot_public_url:
            raise ValueError(
                "WEBEX_BOT_TOKEN is set but WEBEX_BOT_PUBLIC_URL is not. "
                "Webex inbound cannot be enabled without an externally-reachable "
                "URL to register with Webex. Either set WEBEX_BOT_PUBLIC_URL "
                "to your public ingress (e.g. https://abcd.ngrok-free.app) or "
                "unset WEBEX_BOT_TOKEN to disable Webex inbound."
            )
        return self

    @property
    def webex_enabled(self) -> bool:
        """Single source of truth for "is Webex inbound active?".

        Used by the route (returns 503 when False) and the lifespan
        (skips Webex API calls entirely when False). Driven solely by
        the presence of ``webex_bot_token`` so unsetting the token in
        an existing deployment cleanly disables the feature.
        """
        return self.webex_bot_token is not None

    # Webhook-context redaction switch (default OFF).
    # The autonomous agent's published prompt could otherwise contain
    # the entire raw webhook payload (e.g. a GitHub PR body, a
    # PagerDuty incident JSON) which the UI then renders to *any*
    # authenticated viewer, because chat-history rows tagged
    # ``source: 'autonomous'`` are read-accessible to all logged-in
    # users for audit visibility (see ``requireConversationAccess``).
    # Defaulting to OFF means an operator must opt in deliberately
    # before potentially-sensitive webhook bodies are mirrored into
    # broad-readable chat. With this off, the published prompt is
    # the bare ``task.prompt`` plus an opaque
    # ``Context: <redacted N keys>`` marker so debugging "did the
    # webhook fire?" is still possible without exposing payload
    # contents.
    chat_history_include_context: bool = False


@lru_cache
def get_settings() -> Settings:
    return Settings()
