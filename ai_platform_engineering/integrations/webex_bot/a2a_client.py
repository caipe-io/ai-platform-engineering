# Copyright 2025 CAIPE Contributors
# SPDX-License-Identifier: Apache-2.0
"""AG-UI SSE client for Dynamic Agents streaming (Webex bot)."""

from __future__ import annotations

import asyncio
import json
import logging
import re
import uuid
from contextvars import ContextVar
from typing import Any, Dict, Iterator, Optional
from urllib.parse import quote

import httpx

from ai_platform_engineering.integrations.slack_bot.utils.harness_gateway import NativeConversation, stream_gateway

from .utils.feedback_cards import CardVote
from .utils.native_assistant_context import native_assistant_headers

logger = logging.getLogger("caipe.webex_bot.a2a_client")

_SSE_ERROR_BODY_MAX_LEN = 200
_AGENT_NAME_LOOKUP_DEADLINE_SECONDS = 5.0
_SENSITIVE_SSE_ERROR_RE = re.compile(
    r"(?i)(authorization|bearer\s+\S+|access_token|refresh_token|client_secret)",
)

WEBEX_NAMESPACE = uuid.uuid5(uuid.NAMESPACE_URL, "webex.caipe.io")


class AgentAccessDeniedError(Exception):
    """Raised when the API returns 403 agent#use — the user lacks can_use on the agent."""

    def __init__(self, agent_id: str) -> None:
        super().__init__(f"Access denied to agent {agent_id!r}")
        self.agent_id = agent_id

_obo_token_cv: ContextVar[Optional[str]] = ContextVar("caipe_webex_obo_token", default=None)


def set_obo_token(token: Optional[str]) -> object:
    """Bind an OBO token to the current execution context."""

    return _obo_token_cv.set(token)


def get_obo_token() -> Optional[str]:
    return _obo_token_cv.get()


def space_message_to_conversation_id(space_id: str, message_id: str) -> str:
    """Deterministic conversation UUID for a Webex space message thread."""

    return str(uuid.uuid5(WEBEX_NAMESPACE, f"{space_id}:{message_id}"))


class SSEEventType(str):
    RUN_STARTED = "RUN_STARTED"
    RUN_FINISHED = "RUN_FINISHED"
    RUN_ERROR = "RUN_ERROR"
    TEXT_MESSAGE_CONTENT = "TEXT_MESSAGE_CONTENT"
    TEXT_MESSAGE_END = "TEXT_MESSAGE_END"
    TOOL_CALL_START = "TOOL_CALL_START"
    TOOL_CALL_ARGS = "TOOL_CALL_ARGS"
    TOOL_CALL_END = "TOOL_CALL_END"
    TOOL_CALL_RESULT = "TOOL_CALL_RESULT"
    STATE_DELTA = "STATE_DELTA"
    STATE_SNAPSHOT = "STATE_SNAPSHOT"
    CUSTOM = "CUSTOM"
    RAW = "RAW"

    _KNOWN = {
        "RUN_STARTED",
        "RUN_FINISHED",
        "RUN_ERROR",
        "TEXT_MESSAGE_CONTENT",
        "TEXT_MESSAGE_END",
        "TOOL_CALL_START",
        "TOOL_CALL_ARGS",
        "TOOL_CALL_END",
        "TOOL_CALL_RESULT",
        "STATE_DELTA",
        "STATE_SNAPSHOT",
        "CUSTOM",
        "RAW",
    }

    @classmethod
    def is_known(cls, value: str) -> bool:
        return value in cls._KNOWN


class SSEEvent:
    __slots__ = (
        "type",
        "delta",
        "message_id",
        "tool_call_id",
        "tool_call_name",
        "steps",
        "snapshot",
        "name",
        "value",
        "run_id",
        "thread_id",
        "message",
        "outcome",
        "interrupt",
        "metadata",
        "tool_result",
        "native_transport",
        "code",
    )

    def __init__(
        self,
        type: str,
        delta: Optional[str] = None,
        message_id: Optional[str] = None,
        tool_call_id: Optional[str] = None,
        tool_call_name: Optional[str] = None,
        steps: Optional[list] = None,
        snapshot: Optional[dict] = None,
        name: Optional[str] = None,
        value: Optional[Any] = None,
        run_id: Optional[str] = None,
        thread_id: Optional[str] = None,
        message: Optional[str] = None,
        outcome: Optional[str] = None,
        interrupt: Optional[dict] = None,
        metadata: Optional[Dict[str, Any]] = None,
        tool_result: Optional[str] = None,
        native_transport: bool = True,
        code: str | None = None,
    ) -> None:
        self.type = type
        self.delta = delta
        self.message_id = message_id
        self.tool_call_id = tool_call_id
        self.tool_call_name = tool_call_name
        self.steps = steps
        self.snapshot = snapshot
        self.name = name
        self.value = value
        self.run_id = run_id
        self.thread_id = thread_id
        self.message = message
        self.outcome = outcome
        self.interrupt = interrupt
        self.metadata = metadata
        self.tool_result = tool_result
        self.native_transport = native_transport
        self.code = code


def redact_sse_error_body(error_text: str, *, max_len: int = _SSE_ERROR_BODY_MAX_LEN) -> str:
    """Return a safe, truncated SSE error snippet for exceptions."""

    redacted = _SENSITIVE_SSE_ERROR_RE.sub("[REDACTED]", error_text)
    if len(redacted) > max_len:
        return f"{redacted[:max_len]}…"
    return redacted


def streaming_metadata_from_event(event: SSEEvent) -> Dict[str, bool]:
    """Extract ``is_narration`` / ``is_final_answer`` flags from an AG-UI event."""

    meta: Dict[str, bool] = {}
    if event.metadata:
        if event.metadata.get("is_narration"):
            meta["is_narration"] = True
        if event.metadata.get("is_final_answer"):
            meta["is_final_answer"] = True
    if event.type == SSEEventType.CUSTOM and isinstance(event.value, dict):
        if event.value.get("is_narration"):
            meta["is_narration"] = True
        if event.value.get("is_final_answer"):
            meta["is_final_answer"] = True
    return meta


class WebexSSEClient:
    """SSE client for Dynamic Agents via the CAIPE API gateway."""

    def __init__(
        self,
        base_url: str,
        timeout: int = 300,
        auth_client: Optional[Any] = None,
        http_client: Optional[httpx.Client] = None,
        harness_gateway_enabled: bool = False,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self.auth_client = auth_client
        self._http_client = http_client
        self.harness_gateway_enabled = harness_gateway_enabled

    def _get_headers(self, bearer_token: Optional[str] = None) -> Dict[str, str]:
        headers = {
            "Content-Type": "application/json",
            "Accept": "text/event-stream",
            "X-Client-Source": "webex-bot",
            "User-Agent": "caipe-webex-bot/0.5.0",
        }
        chosen = bearer_token or get_obo_token()
        if chosen:
            headers["Authorization"] = f"Bearer {chosen}"
        elif self.auth_client:
            token = self.auth_client.get_access_token()
            headers["Authorization"] = f"Bearer {token}"
        return headers

    def submit_thread_feedback(
        self,
        *,
        workspace_id: str,
        reason: str,
        vote: CardVote | None = None,
        agent_id: str,
        thread_key: str,
        client_context: dict[str, Any],
        bearer_token: str,
    ) -> str:
        """Send a rating or correction with the authenticated Webex event's scope and identity."""
        url = f"{self.base_url}/api/feedback"
        payload = {
            "source": "webex",
            "feedbackType": "like" if vote and vote.value == "thumbs_up" else "dislike",
            "value": vote.value if vote else "thread_correction",
            **({"reason": reason} if not vote else {}),
            **({"category": vote.category} if vote and vote.category else {}),
            "workspaceId": workspace_id,
            "botId": client_context["webex_bot_id"],
            "channelId": client_context["webex_space_id"],
            "threadTs": client_context["webex_thread_parent_id"],
            "messageId": vote.turn if vote else client_context["webex_message_id"],
            "agentId": agent_id,
        }
        body = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode()
        proof = native_assistant_headers(
            url=url,
            payload={"conversation_id": thread_key, "agent_id": agent_id, "client_context": client_context},
            body=body,
            bearer_token=bearer_token,
        )
        if not proof:
            logger.warning("Webex thread feedback requires a signed event context")
            return "Feedback is unavailable here. Please contact your admin."
        headers = {**self._get_headers(bearer_token), **proof, "Accept": "application/json"}
        client = self._http_client or httpx.Client(timeout=10)
        try:
            response = client.post(url, content=body, headers=headers, timeout=10)
            response.raise_for_status()
            result = response.json()
            if isinstance(result, dict) and result.get("success") is True:
                if result.get("suggestionQueued") is True:
                    return "Feedback sent. Your correction will be used to draft a suggestion for the agent owner."
                return "Your feedback was recorded."
        except (httpx.HTTPError, ValueError) as exc:
            logger.warning("Unable to save Webex thread feedback (type=%s)", type(exc).__name__)
        finally:
            if self._http_client is None:
                client.close()
        return "I couldn't save your feedback. Please try again."

    def stream_chat(
        self,
        message: str,
        conversation_id: str,
        agent_id: str,
        trace_id: Optional[str] = None,
        client_context: Optional[Dict[str, Any]] = None,
        bearer_token: Optional[str] = None,
        reasoning_effort: Optional[str] = None,
    ) -> Iterator[SSEEvent]:
        payload: Dict[str, Any] = {
            "message": message,
            "conversation_id": conversation_id,
            "agent_id": agent_id,
            "protocol": "agui",
            "trace_id": trace_id,
        }
        if client_context:
            payload["client_context"] = client_context
        if reasoning_effort:
            payload["reasoning_effort"] = reasoning_effort

        if self.harness_gateway_enabled:
            client = self._http_client or httpx.Client(timeout=self.timeout)
            try:
                for data in stream_gateway(client, self.base_url, payload, lambda: self._get_headers(bearer_token)):
                    event = self._parse_event(data, native_transport=False)
                    if event is not None:
                        yield event
                return
            except NativeConversation:
                # An explicit pre-admission native/app binding uses the signed
                # native SSE path below; no Engine execution was started.
                pass
            finally:
                if self._http_client is None:
                    client.close()

        url = f"{self.base_url}/api/v1/chat/stream/start"
        yield from self._stream_sse(url, payload, bearer_token=bearer_token)

    def resume_stream(
        self, agent_id: str, conversation_id: str, form_data: str,
        client_context: dict[str, Any], bearer_token: str,
    ) -> Iterator[SSEEvent]:
        payload = {
            "conversation_id": conversation_id, "agent_id": agent_id,
            "resume_data": form_data, "protocol": "agui", "client_context": client_context,
        }
        yield from self._stream_sse(f"{self.base_url}/api/v1/chat/stream/resume", payload, bearer_token=bearer_token)

    def get_agent_name(
        self,
        *,
        agent_id: str,
        bearer_token: Optional[str] = None,
    ) -> Optional[str]:
        """Read the agent display name through the caller-authorized BFF API."""

        caller_token = bearer_token or get_obo_token()
        if not caller_token:
            return None

        async def lookup() -> Optional[str]:
            # Bound the complete response, including a peer that keeps sending
            # bytes often enough to avoid an individual read timeout.
            async with asyncio.timeout(_AGENT_NAME_LOOKUP_DEADLINE_SECONDS):
                async with httpx.AsyncClient(timeout=_AGENT_NAME_LOOKUP_DEADLINE_SECONDS) as client:
                    headers = self._get_headers(bearer_token=caller_token)
                    headers["Accept"] = "application/json"
                    response = await client.get(
                        f"{self.base_url}/api/dynamic-agents/agents/{quote(agent_id, safe='')}",
                        headers=headers,
                    )
                    if response.status_code != 200:
                        logger.debug("Agent display-name lookup returned status=%s", response.status_code)
                        return None
                    payload = response.json()
                    data = payload.get("data", payload) if isinstance(payload, dict) else None
                    name = data.get("name") if isinstance(data, dict) else None
                    return name.strip() if isinstance(name, str) and name.strip() else None

        try:
            return asyncio.run(lookup())
        except (httpx.HTTPError, ValueError, TimeoutError) as exc:
            logger.warning("Agent display-name lookup failed (type=%s)", type(exc).__name__)
            return None

    def create_conversation(
        self,
        *,
        title: str,
        agent_id: str,
        idempotency_key: str,
        metadata: Optional[Dict[str, Any]] = None,
        bearer_token: Optional[str] = None,
        existing_only: bool = False,
    ) -> Dict[str, Any]:
        """Create or retrieve the CAIPE conversation backing a Webex thread."""

        payload: Dict[str, Any] = {
            "title": title,
            "client_type": "webex",
            "agent_id": agent_id,
            "idempotency_key": idempotency_key,
        }
        if metadata:
            payload["metadata"] = metadata
        if existing_only:
            payload["existing_only"] = True

        client = self._http_client
        owns_client = client is None
        if owns_client:
            client = httpx.Client(timeout=30)
        assert client is not None
        try:
            response = client.post(
                f"{self.base_url}/api/chat/conversations",
                json=payload,
                headers={
                    **self._get_headers(bearer_token=bearer_token),
                    "Accept": "application/json",
                },
            )
            if response.status_code == 403:
                try:
                    body = response.json()
                    code = body.get("code") if isinstance(body, dict) else None
                except json.JSONDecodeError:
                    code = None
                if code == "agent#use":
                    raise AgentAccessDeniedError(agent_id)
            if response.status_code not in (200, 201):
                if existing_only and response.status_code == 404:
                    return {}
                safe_detail = redact_sse_error_body(response.text)
                raise RuntimeError(
                    f"Conversation create failed: {response.status_code} {safe_detail}"
                )
            data = response.json()
            result = data.get("data", data)
            conversation = result.get("conversation", {})
            conversation_id = str(conversation.get("_id") or "")
            if not conversation_id:
                raise RuntimeError("Conversation create response missing conversation id")
            return {
                "conversation_id": conversation_id,
                "created": bool(result.get("created", True)),
                "metadata": conversation.get("metadata", {}),
                "agent_id": next(
                    (participant.get("id") for participant in (conversation.get("participants") or [])
                     if participant.get("type") == "agent"),
                    None,
                ),
            }
        except httpx.HTTPError as exc:
            raise RuntimeError(f"Failed to create Webex conversation: {exc}") from exc
        finally:
            if owns_client:
                client.close()

    def update_conversation_metadata(
        self,
        conversation_id: str,
        metadata: Dict[str, Any],
        bearer_token: Optional[str] = None,
    ) -> None:
        """Merge keys into an existing conversation's metadata.

        Calls ``PATCH /api/chat/conversations/{id}/metadata``. Only the
        ``metadata`` field is updated — no other conversation fields are
        touched. Failures are logged, not raised, so a metadata-persist
        error never breaks the Webex reply that triggered it.
        """
        url = f"{self.base_url}/api/chat/conversations/{conversation_id}/metadata"
        headers = {
            **self._get_headers(bearer_token=bearer_token),
            "Accept": "application/json",
        }
        client = self._http_client
        owns_client = client is None
        if owns_client:
            client = httpx.Client(timeout=30)
        assert client is not None
        try:
            response = client.patch(url, json={"metadata": metadata}, headers=headers)
            if response.status_code not in (200, 204):
                logger.warning(
                    "Failed to update Webex conversation metadata: status=%s body=%s",
                    response.status_code,
                    response.text[:500],
                )
        finally:
            if owns_client:
                client.close()

    def add_message(
        self,
        *,
        conversation_id: str,
        message_id: str,
        role: str,
        metadata: Optional[Dict[str, Any]] = None,
        content: str = "",
        bearer_token: Optional[str] = None,
    ) -> None:
        """Persist a single message row via the caller-authorized shared API.

        Calls ``POST /api/chat/conversations/{id}/messages``. Mirrors the
        Slack bot's ``SSEClient.add_message``: records per-turn message
        metadata (source, agent, latency, linking) so admin stats count
        Webex messages the same way as web and Slack. The Webex dispatcher
        supplies full turn content so truncated responses can be read in the
        browser. Other callers may omit ``content`` for metadata-only rows.

        The upsert is keyed on ``message_id``, so this is idempotent — a
        retried dispatch updates the row instead of duplicating it.
        """
        url = f"{self.base_url}/api/chat/conversations/{conversation_id}/messages"
        headers = {
            **self._get_headers(bearer_token=bearer_token),
            "Accept": "application/json",
        }
        payload: Dict[str, Any] = {
            "message_id": message_id,
            "role": role,
            "content": content,
        }
        if metadata:
            payload["metadata"] = metadata

        client = self._http_client
        owns_client = client is None
        if owns_client:
            client = httpx.Client(timeout=30)
        assert client is not None
        try:
            response = client.post(url, json=payload, headers=headers)
            if response.status_code not in (200, 201):
                safe_detail = redact_sse_error_body(response.text)
                raise RuntimeError(
                    f"Failed to add Webex message: {response.status_code} {safe_detail}"
                )
        finally:
            if owns_client:
                client.close()

    def _stream_sse(
        self,
        url: str,
        payload: Dict[str, Any],
        bearer_token: Optional[str] = None,
    ) -> Iterator[SSEEvent]:
        headers = self._get_headers(bearer_token=bearer_token)
        body = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode()
        headers.update(native_assistant_headers(url=url, payload=payload, body=body,
            bearer_token=headers.get("Authorization", "").removeprefix("Bearer ")))
        client = self._http_client
        owns_client = client is None
        if owns_client:
            client = httpx.Client(timeout=self.timeout)
        assert client is not None
        try:
            with client.stream(
                "POST",
                url,
                content=body,
                headers=headers,
            ) as response:
                if not response.is_success:
                    error_text = response.read().decode(errors="replace")
                    safe_detail = redact_sse_error_body(error_text)
                    raise RuntimeError(f"SSE request failed: {response.status_code} {safe_detail}")

                buffer = ""
                for chunk in response.iter_text():
                    if not chunk:
                        continue
                    buffer += chunk
                    while "\n" in buffer:
                        line_end = buffer.index("\n")
                        line = buffer[:line_end].strip()
                        buffer = buffer[line_end + 1 :]
                        if line.startswith("data: "):
                            json_str = line[6:].strip()
                            if json_str:
                                event = self._parse_event(json_str)
                                if event is not None:
                                    yield event
        except httpx.HTTPError as exc:
            raise RuntimeError(f"Failed to connect to SSE endpoint at {url}: {exc}") from exc
        finally:
            if owns_client:
                client.close()

    def _parse_event(self, json_str: str, *, native_transport: bool = True) -> Optional[SSEEvent]:
        try:
            data = json.loads(json_str)
        except json.JSONDecodeError:
            return None

        raw_type = data.get("type", "")
        if not SSEEventType.is_known(raw_type):
            return None

        steps = None
        if raw_type == SSEEventType.STATE_DELTA:
            raw_delta = data.get("delta")
            if isinstance(raw_delta, list):
                steps = raw_delta
            elif isinstance(raw_delta, dict):
                steps = raw_delta.get("steps")

        snapshot = data.get("snapshot") if raw_type == SSEEventType.STATE_SNAPSHOT else None

        metadata_raw = data.get("metadata")
        metadata = metadata_raw if isinstance(metadata_raw, dict) else None

        return SSEEvent(
            type=raw_type,
            delta=(
                data.get("delta")
                if raw_type in (SSEEventType.TEXT_MESSAGE_CONTENT, SSEEventType.TOOL_CALL_ARGS)
                else None
            ),
            message_id=data.get("messageId"),
            tool_call_id=data.get("toolCallId") or data.get("tool_call_id"),
            tool_call_name=data.get("toolCallName"),
            native_transport=native_transport,
            tool_result=data.get("content") if raw_type == SSEEventType.TOOL_CALL_RESULT else None,
            steps=steps,
            snapshot=snapshot,
            name=data.get("name"),
            value=data.get("value"),
            run_id=data.get("runId"),
            thread_id=data.get("threadId"),
            message=data.get("message"),
            code=data.get("code"),
            outcome=data.get("outcome"),
            interrupt=data.get("interrupt"),
            metadata=metadata,
        )
