# Copyright 2025 CAIPE Contributors
# SPDX-License-Identifier: Apache-2.0
"""Threaded Webex responses for denials and Dynamic Agent streaming."""

from __future__ import annotations

import asyncio
import logging
import os
import re
import time
from dataclasses import dataclass
from datetime import datetime
from html import escape
from typing import Any, Protocol
from urllib.parse import quote, urlsplit

import httpx

from ai_platform_engineering.integrations.slack_bot.utils.prompt_proposal import (
    PromptProposalReply,
    parse_prompt_decision,
    submit_prompt_decision,
)

from .a2a_client import (
    AgentAccessDeniedError,
    SSEEventType,
    WebexSSEClient,
    space_message_to_conversation_id,
)
from .app import WebexMessageResult
from .utils.chat_envelope import augment_webex_client_context
from .utils.feedback import parse_thread_feedback
from .utils.feedback_cards import CardVote, feedback_card, feedback_cards_enabled
from .utils.message_limits import WEBEX_MESSAGE_MAX_BYTES, bounded_markdown
from .utils.native_assistant_context import native_assistant_headers
from .utils.reasoning_effort import get_default_pending_effort_store
from .utils.thread_ownership import ThreadOwnerCache, get_default_thread_owner_cache
from .utils.user_messages import FRIENDLY_REASON_MESSAGES, GENERIC_REQUEST_DENIED_MESSAGE
from .utils.webex_markdown import format_webex_markdown
from .utils.webex_bot_catalog import configured_webex_bot
from .utils.webex_runtime_policy import should_post_denial_notice

logger = logging.getLogger("caipe.webex_bot.webex_responder")

WEBEX_API_BASE_URL = "https://webexapis.com/v1"
# Avoid spamming duplicate 1:1 linking cards when the user retries before completing SSO.
# The OAuth state cookie set by the UI BFF expires after 10 minutes. Keep the resend
# guard shorter so we never point users at an expired card.
_LINKING_CARD_COOLDOWN_SECONDS = 9 * 60
_recent_linking_cards_sent: dict[str, float] = {}


class WebexApiProtocol(Protocol):
    def create_message(
        self,
        *,
        markdown: str,
        room_id: str | None = None,
        parent_id: str | None = None,
        person_id: str | None = None,
        attachments: list[dict[str, Any]] | None = None,
    ) -> str: ...

    def update_message(self, *, message_id: str, room_id: str, markdown: str) -> None: ...

    def get_message(self, *, message_id: str) -> dict[str, Any] | None: ...

    def list_messages(
        self,
        *,
        room_id: str,
        parent_id: str | None = None,
        before_message_id: str | None = None,
        max_messages: int = 10,
    ) -> list[dict[str, Any]]: ...


class WebexRestApi:
    """Minimal Webex messages API client."""

    def __init__(
        self,
        *,
        access_token: str | None = None,
        base_url: str = WEBEX_API_BASE_URL,
        http_client: httpx.Client | None = None,
    ) -> None:
        token = access_token or os.environ.get("WEBEX_INTEGRATION_BOT_ACCESS_TOKEN", "")
        if not token.strip():
            raise ValueError("WEBEX_INTEGRATION_BOT_ACCESS_TOKEN is required for Webex replies")
        self._token = token.strip()
        self._base_url = base_url.rstrip("/")
        self._http_client = http_client

    def create_message(
        self,
        *,
        markdown: str,
        room_id: str | None = None,
        parent_id: str | None = None,
        person_id: str | None = None,
        attachments: list[dict[str, Any]] | None = None,
    ) -> str:
        payload: dict[str, Any] = {"markdown": markdown}
        if room_id:
            payload["roomId"] = room_id
        if person_id:
            payload["toPersonId"] = person_id
        if parent_id:
            payload["parentId"] = parent_id
        if attachments:
            payload["attachments"] = attachments
        data = self._request("POST", "/messages", json=payload)
        message_id = data.get("id")
        return str(message_id) if message_id else ""

    def update_message(self, *, message_id: str, room_id: str, markdown: str) -> None:
        self._request("PUT", f"/messages/{message_id}", json={"roomId": room_id, "markdown": markdown})

    def get_message(self, *, message_id: str) -> dict[str, Any] | None:
        data = self._request("GET", f"/messages/{message_id}")
        return data if data else None

    def list_messages(
        self,
        *,
        room_id: str,
        parent_id: str | None = None,
        before_message_id: str | None = None,
        max_messages: int = 10,
    ) -> list[dict[str, Any]]:
        params: dict[str, Any] = {"roomId": room_id, "max": max(1, max_messages)}
        if parent_id:
            params["parentId"] = parent_id
        if before_message_id:
            params["beforeMessage"] = before_message_id
        data = self._request("GET", "/messages", params=params)
        items = data.get("items")
        return items if isinstance(items, list) else []

    def _request(
        self,
        method: str,
        path: str,
        *,
        json: dict[str, Any] | None = None,
        params: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        client = self._http_client
        owns_client = client is None
        if owns_client:
            client = httpx.Client(timeout=30)
        assert client is not None
        try:
            response = client.request(
                method,
                f"{self._base_url}{path}",
                headers={
                    "Authorization": f"Bearer {self._token}",
                    "Content-Type": "application/json",
                    "Accept": "application/json",
                    "User-Agent": "caipe-webex-bot/0.5.0",
                },
                json=json,
                params=params,
            )
            response.raise_for_status()
            if not response.content:
                return {}
            return response.json()
        finally:
            if owns_client:
                client.close()


class WebexResponder:
    """Reply to the original Webex message thread."""

    def __init__(self, *, webex_api: WebexApiProtocol | None = None) -> None:
        self._webex_api = webex_api or WebexRestApi()

    async def reply_to_result(self, event: dict[str, Any], result: WebexMessageResult) -> None:
        """Send a threaded denial/error reply for non-ignored non-dispatched results."""

        if result.ignored or result.dispatched:
            return
        room_id, parent_id = _thread_refs(event)
        if not room_id or not parent_id:
            logger.warning("Cannot send Webex reply without room_id and parent_id")
            return
        if result.reason_code == "WEBEX_USER_NOT_LINKED":
            if result.linking_url:
                await self._reply_with_private_linking_card(
                    event, room_id=room_id, parent_id=parent_id, result=result
                )
                return
            # Linking URL minting failed (e.g. misconfigured base URL in
            # production, which must be HTTPS) — no DM to send. Fall back to
            # a threaded text reply so explicit invocations are never met
            # with silence, mirroring Slack's unlinked_fallback admin-contact
            # copy.
            if not should_post_denial_notice(
                silence_env=False,
                explicit_invocation=result.explicit_invocation,
            ):
                logger.info(
                    "Suppressing Webex denial reply reason=%s explicit_invocation=%s",
                    result.reason_code,
                    result.explicit_invocation,
                )
                return
            await self._reply_to_thread(
                room_id=room_id,
                parent_id=parent_id,
                markdown=(
                    "Your Webex account could not be linked because the bot is "
                    "not configured to mint linking URLs. Please contact your admin."
                ),
            )
            return

        if not should_post_denial_notice(
            silence_env=False,
            explicit_invocation=result.explicit_invocation,
        ):
            logger.info(
                "Suppressing Webex denial reply reason=%s explicit_invocation=%s",
                result.reason_code,
                result.explicit_invocation,
            )
            return

        markdown = _markdown_for_result(result)
        if not markdown:
            return
        await asyncio.to_thread(
            self._webex_api.create_message,
            room_id=room_id,
            parent_id=parent_id,
            markdown=markdown,
        )

    async def _reply_with_private_linking_card(
        self,
        event: dict[str, Any],
        *,
        room_id: str,
        parent_id: str,
        result: WebexMessageResult,
    ) -> None:
        person_id = _person_ref(event)
        app_name = _app_name()
        if not person_id:
            logger.warning("Cannot send Webex 1:1 linking card without person_id")
            await self._reply_to_thread(
                room_id=room_id,
                parent_id=parent_id,
                markdown=(
                    f"I could not identify your Webex user for private linking. Open {app_name} "
                    "and try account linking, then retry your request."
                ),
            )
            return

        now = time.time()
        last_sent = _recent_linking_cards_sent.get(person_id)
        if (
            last_sent is not None and now - last_sent < _LINKING_CARD_COOLDOWN_SECONDS
        ) or await self._recent_linking_card_exists(room_id=room_id, app_name=app_name, now=now):
            await self._reply_to_thread(
                room_id=room_id,
                parent_id=parent_id,
                markdown=(
                    f"Your Webex account still needs to be linked to {app_name}. "
                    "Open your **1:1 chat with me** and tap **Link with SSO** on the card I sent earlier "
                    "(links expire after 10 minutes). After linking, retry here — no need to wait for a new card."
                ),
            )
            return

        try:
            await asyncio.to_thread(
                self._webex_api.create_message,
                person_id=person_id,
                markdown=f"Link your {app_name} account to Webex to continue.",
                attachments=[_linking_card(app_name, result.linking_url)],
            )
            _recent_linking_cards_sent[person_id] = now
        except Exception as exc:  # noqa: BLE001
            logger.warning("Could not send Webex 1:1 linking card (type=%s)", type(exc).__name__)
            await self._reply_to_thread(
                room_id=room_id,
                parent_id=parent_id,
                markdown=(
                    f"I could not send you a 1:1 Webex linking message. Open {app_name} and "
                    "try account linking, then retry your request."
                ),
            )
            return

        await self._reply_to_thread(
            room_id=room_id,
            parent_id=parent_id,
            markdown=(
                f"I sent you a 1:1 Webex message to link your {app_name} account. "
                "Complete linking there, then retry your request."
            ),
        )

    async def _recent_linking_card_exists(self, *, room_id: str, app_name: str, now: float) -> bool:
        # Webex WDM can replay messages across reconnects or across duplicate
        # bot instances. The in-memory person cache is still fast, but checking
        # the 1:1 room history prevents another card after a local restart.
        try:
            messages = await asyncio.to_thread(
                self._webex_api.list_messages,
                room_id=room_id,
                max_messages=20,
            )
        except Exception as exc:  # noqa: BLE001
            logger.debug("Could not inspect Webex room for recent linking cards (type=%s)", type(exc).__name__)
            return False

        for message in messages:
            if not _looks_like_linking_message(message, app_name=app_name):
                continue
            created_at = _message_created_at(message)
            if created_at is not None and now - created_at <= _LINKING_CARD_COOLDOWN_SECONDS:
                return True
        return False

    async def _reply_to_thread(self, *, room_id: str, parent_id: str, markdown: str) -> None:
        await asyncio.to_thread(
            self._webex_api.create_message,
            room_id=room_id,
            parent_id=parent_id,
            markdown=markdown,
        )


@dataclass
class _ReplyDelivery:
    """Budget edits per message; delivery failures must not interrupt the agent stream."""

    api: WebexApiProtocol
    room_id: str
    parent_id: str
    max_edits: int
    message_id: str | None = None
    edits: int = 0
    blocked: bool = False
    last_markdown: str = ""

    @property
    def can_stream(self) -> bool:
        return bool(self.message_id) and not self.blocked and self.edits < self.max_edits - 1

    def publish(self, markdown: str, *, final: bool = False) -> bool:
        if markdown == self.last_markdown:
            return True
        edit_limit = self.max_edits if final else self.max_edits - 1
        if self.message_id and not self.blocked and self.edits < edit_limit:
            # Count attempts: a timeout may have occurred after Webex accepted the edit.
            self.edits += 1
            try:
                self.api.update_message(message_id=self.message_id, room_id=self.room_id, markdown=markdown)
                self.last_markdown = markdown
                return True
            except httpx.HTTPError as exc:
                self.blocked = True
                logger.warning("Webex reply edit failed; deferring to final reply (type=%s)", type(exc).__name__)
        if not final:
            return False
        # A rejected edit (including an edit-limit response) never retries the
        # exhausted message. Post one final reply under the original thread root.
        try:
            self.message_id = self.api.create_message(
                room_id=self.room_id, parent_id=self.parent_id, markdown=markdown
            )
            self.edits = 0
            self.blocked = False
            self.last_markdown = markdown
            return True
        except httpx.HTTPError as exc:
            logger.warning("Webex final reply could not be delivered (type=%s)", type(exc).__name__)
            return False


class WebexThreadedStreamDispatcher:
    """Dispatch allowed messages to Dynamic Agents and stream results into a Webex thread."""

    def __init__(
        self,
        *,
        webex_api: WebexApiProtocol | None = None,
        sse_client: WebexSSEClient | None = None,
        update_every_chars: int = 240,
        max_message_edits: int | None = None,
        update_interval_seconds: float = 1.0,
        thread_owner_cache: ThreadOwnerCache | None = None,
    ) -> None:
        self._webex_api = webex_api or WebexRestApi()
        self._sse_client = sse_client or WebexSSEClient(
            os.environ.get("CAIPE_API_URL", "http://caipe-ui:3000"),
            harness_gateway_enabled=os.environ.get("WEBEX_HARNESS_GATEWAY_ENABLED", "false").lower() == "true",
        )
        self._update_every_chars = max(1, update_every_chars)
        self._max_message_edits = (
            max_message_edits if max_message_edits is not None
            else int(os.environ.get("WEBEX_MESSAGE_MAX_EDITS", "10"))
        )
        if not 1 <= self._max_message_edits <= 20:
            raise ValueError("WEBEX_MESSAGE_MAX_EDITS must be between 1 and 20")
        self._update_interval_seconds = max(0.0, update_interval_seconds)
        self._thread_owner_cache = thread_owner_cache or get_default_thread_owner_cache()

    async def __call__(self, payload: dict[str, Any]) -> None:
        await asyncio.to_thread(self._dispatch_sync, payload)

    def _dispatch_sync(self, payload: dict[str, Any]) -> None:
        room_id = str(payload.get("webex_room_id") or "")
        message_id = str(payload.get("message_id") or "")
        thread_parent_id = str(payload.get("thread_parent_id") or "")
        parent_id = thread_parent_id or message_id
        space_id = str(payload.get("space_id") or "")
        agent_id = str(payload.get("agent_id") or "")
        bot_id = str(payload.get("bot_id") or "")
        bot_name = str(payload.get("bot_display_name") or _reply_bot_name(bot_id))
        text = str(payload.get("text") or "")
        person_id = str(payload.get("person_id") or "")
        obo_token = str(payload.get("obo_token") or "")
        is_direct = bool(payload.get("is_direct") or False)
        if not all((room_id, message_id, parent_id, space_id, agent_id, text, obo_token)):
            raise ValueError("Webex threaded stream dispatch payload is missing required fields")

        t0 = time.monotonic()
        delivery = _ReplyDelivery(self._webex_api, room_id, parent_id, self._max_message_edits)
        explicit_invocation = payload.get("explicit_invocation") is True
        decision = parse_prompt_decision(text) if is_direct else (
            _webex_prompt_decision(text, bot_name) if explicit_invocation else None
        )
        if decision and not thread_parent_id:
            delivery.publish("Reply inside the thread where you requested the change.", final=True)
            return
        proposal = PromptProposalReply(direct=is_direct)
        resume = None
        accumulated = ""
        last_sent_len = 0
        agent_name = "Assistant"
        last_update_at = float("-inf")
        preview_frozen = False
        finished = False

        client_context = {
            "source": "webex",
            "surface": "webex",
            **({"interaction_type": "mention"} if explicit_invocation and not is_direct else {}),
            "webex_space_id": space_id,
            "webex_room_id": room_id,
            "webex_is_direct": is_direct,
            **({"webex_bot_id": bot_id} if bot_id else {}),
            "webex_message_id": message_id,
            "webex_thread_parent_id": parent_id,
        }
        thread_key = f"{bot_id}:{space_id}:{parent_id}" if bot_id else f"{space_id}:{parent_id}"
        vote = payload.get("card_vote")
        if isinstance(vote, CardVote):
            if thread_parent_id and feedback_cards_enabled():
                acknowledgment = self._sse_client.submit_thread_feedback(
                    workspace_id=str(payload.get("workspace_id") or ""), reason="", vote=vote,
                    agent_id=agent_id, thread_key=f"webex:{thread_key}", client_context=client_context,
                    bearer_token=obo_token,
                )
                if is_direct:
                    delivery.publish(f"{acknowledgment}{_BOT_REPLY_MARKER}", final=True)
            return
        feedback_reason = payload.get("feedback_reason")
        if isinstance(feedback_reason, str):
            if not thread_parent_id:
                acknowledgment = "Reply in the thread where I answered to give feedback."
            elif not feedback_reason:
                acknowledgment = "Add what I got wrong after `correction:` or `👎`."
            else:
                acknowledgment = self._sse_client.submit_thread_feedback(
                    workspace_id=str(payload.get("workspace_id") or ""),
                    reason=feedback_reason,
                    agent_id=agent_id,
                    thread_key=f"webex:{thread_key}",
                    client_context=client_context,
                    bearer_token=obo_token,
                )
            delivery.publish(f"{acknowledgment}{_BOT_REPLY_MARKER}", final=True)
            return

        routed_agent_id = agent_id
        feedback_hint = (
            os.environ.get("WEBEX_FEEDBACK_HINT_ENABLED", "false").strip().lower() == "true"
            and bool(bot_id)
            and len(os.environ.get("WEBEX_LINK_HMAC_SECRET", "").strip().encode()) >= 32
        )
        try:
            conversation = self._sse_client.create_conversation(
                title="Prompt review" if decision else (text[:50].strip() or "Webex Thread"),
                agent_id=agent_id,
                idempotency_key=f"webex:{thread_key}",
                metadata={
                    "surface": "webex",
                    "webex_space_id": space_id,
                    "webex_message_id": parent_id,
                    "webex_room_id": room_id,
                    "webex_is_direct": is_direct,
                    **({"webex_bot_id": bot_id} if bot_id else {}),
                    **({"owner_connector_id": person_id} if person_id else {}),
                },
                bearer_token=obo_token,
                **({"existing_only": True} if decision else {}),
            )
            conversation_id = str(
                conversation.get("conversation_id")
                or space_message_to_conversation_id(space_id, parent_id)
            )
            if decision:
                review_agent = conversation.get("agent_id")
                if conversation.get("created") or not conversation.get("conversation_id") or not review_agent:
                    delivery.publish("No pending prompt change matches that code in this thread.", final=True)
                    return

                def sign(url: str, body: bytes) -> dict[str, str]:
                    return native_assistant_headers(
                        url=url,
                        payload={"conversation_id": conversation_id, "agent_id": review_agent,
                                 "client_context": client_context},
                        body=body,
                        bearer_token=obo_token,
                    )

                outcome = submit_prompt_decision(
                    base_url=self._sse_client.base_url,
                    surface="webex",
                    conversation_id=conversation_id,
                    bearer=obo_token,
                    command=decision,
                    sign=sign,
                    **({"agent_id": review_agent} if decision[0] == "continue" else {}),
                )
                if decision[0] != "continue" or outcome.resume is None:
                    delivery.publish(outcome.label, final=True)
                resume = outcome.resume
                if resume is None:
                    return
                agent_id = resume.agent_id
                delivery = _ReplyDelivery(self._webex_api, room_id, parent_id, self._max_message_edits)

            agent_message = "" if resume else _message_with_thread_context(
                self._webex_api,
                room_id=room_id,
                parent_id=parent_id,
                message_id=message_id,
                text=text,
                bot_name=bot_name,
            )

            # Thread ownership: once an agent has responded in this thread,
            # keep routing follow-ups to it even if the space's agent route
            # changes later — mirrors Slack's thread-owner pinning. Only
            # replies (never the root message) look up an existing owner;
            # thread_parent_id is populated exclusively on true replies.
            # Resolve ownership before dispatching the request so follow-ups
            # continue with the agent that owns the thread.
            conv_metadata = conversation.get("metadata") or {}
            pending_effort_store = get_default_pending_effort_store()
            staged_effort = (
                pending_effort_store.consume(person_id, space_id)
                if not resume and is_direct and person_id
                else None
            )
            reasoning_effort = staged_effort or conv_metadata.get("reasoning_effort")
            if staged_effort:
                try:
                    self._sse_client.update_conversation_metadata(
                        conversation_id,
                        {"reasoning_effort": staged_effort},
                        bearer_token=obo_token,
                    )
                except Exception as exc:
                    pending_effort_store.set(person_id, space_id, staged_effort)
                    logger.warning(
                        "Could not persist reasoning effort for conversation %s: %s",
                        conversation_id,
                        exc,
                    )
            if thread_parent_id and not resume:
                owner_id = self._thread_owner_cache.get(thread_key) or conv_metadata.get(
                    "thread_owner_agent_id"
                )
                if owner_id and owner_id != agent_id:
                    logger.info(
                        "Webex thread space=%s parent=%s owned by agent=%s, "
                        "overriding requested agent=%s",
                        space_id,
                        parent_id,
                        owner_id,
                        agent_id,
                    )
                    agent_id = owner_id

            try:
                agent_name = self._sse_client.get_agent_name(
                    agent_id=agent_id, bearer_token=obo_token
                ) or "Assistant"
            except Exception as exc:  # noqa: BLE001 - display name is best-effort
                logger.warning("Agent display-name lookup failed (type=%s)", type(exc).__name__)
                agent_name = "Assistant"

            if resume is None:
                delivery.publish(_bounded_agent_reply(agent_name, "Working on it...", bot_name=bot_name, is_direct=is_direct), final=True)

            self._thread_owner_cache.set(thread_key, agent_id)
            if not resume and not conv_metadata.get("thread_owner_agent_id"):
                try:
                    self._sse_client.update_conversation_metadata(
                        conversation_id,
                        {"thread_owner_agent_id": agent_id},
                        bearer_token=obo_token,
                    )
                except Exception:  # noqa: BLE001 - metadata persistence is best-effort
                    logger.warning("Failed to persist Webex thread owner metadata")

            # Propagate originating space context so RAG/PDP can
            # derive team_id from channel_id. 1:1
            # rooms are signalled by absence of a channel_team_mappings row
            # downstream, so we always emit surface_kind="channel"
            # here; the receiving server treats unmapped channel_ids as
            # DM-like for personal-team-union evaluation.
            client_context = augment_webex_client_context(
                client_context,
                space_id=space_id,
                thread_parent_id=parent_id if thread_parent_id else None,
                surface_kind="channel",
            )
            if resume:
                events = self._sse_client.resume_stream(
                    agent_id=agent_id, conversation_id=conversation_id, form_data=resume.data(),
                    bearer_token=obo_token, client_context=client_context,
                )
            else:
                instructions = payload.get("channel_instructions")
                if not is_direct and routed_agent_id == agent_id and isinstance(instructions, str) and instructions:
                    agent_message = (
                        "Use the space guidance set by the agent owner for this Webex request.\n"
                        f"<channel_guidance>{escape(instructions, quote=False)}</channel_guidance>\n\n"
                        f"{agent_message}"
                    )
                events = self._sse_client.stream_chat(
                    message=agent_message, conversation_id=conversation_id, agent_id=agent_id,
                    bearer_token=obo_token, client_context=client_context, reasoning_effort=reasoning_effort,
                )
            for event in events:
                if event.type == SSEEventType.RUN_FINISHED:
                    finished = True
                if event.native_transport:
                    if event.type == SSEEventType.TOOL_CALL_START:
                        proposal.begin(event.tool_call_name, event.tool_call_id)
                    elif event.type == SSEEventType.TOOL_CALL_RESULT:
                        proposal.receive_result(event.tool_call_id, event.tool_result)
                if proposal.replaces_reply:
                    if event.type in {SSEEventType.RUN_FINISHED, SSEEventType.RUN_ERROR}:
                        break
                    continue
                if event.type == SSEEventType.TEXT_MESSAGE_CONTENT and event.delta:
                    accumulated += event.delta
                    now = time.monotonic()
                    if (
                        not preview_frozen and delivery.can_stream
                        and len(accumulated) - last_sent_len >= self._update_every_chars
                        and now - last_update_at >= self._update_interval_seconds
                    ):
                        preview_body = format_webex_markdown(accumulated, preview=True)
                        if preview_body.strip():
                            delivery.publish(_bounded_agent_reply(
                                agent_name, preview_body, bot_name=bot_name, is_direct=is_direct,
                                feedback_hint=feedback_hint, notice="\n\n_Response continues…_",
                            ))
                        last_sent_len = len(accumulated)
                        last_update_at = now
                        preview_frozen = _reply_exceeds_limit(
                            agent_name, preview_body, bot_name=bot_name, is_direct=is_direct, feedback_hint=feedback_hint,
                        )
                elif event.type == SSEEventType.RUN_ERROR:
                    if resume and event.code == "platform_review_already_resumed":
                        return
                    message = event.message or "The agent run failed."
                    delivery.publish(_bounded_agent_reply(agent_name, message, bot_name=bot_name, is_direct=is_direct), final=True)
                    return
        except AgentAccessDeniedError as exc:
            logger.info(
                "Agent access denied for Webex thread space=%s agent=%s",
                space_id,
                exc.agent_id,
            )
            delivery.publish(
                _bounded_agent_reply(
                    agent_name,
                    (
                        f"You don't have permission to use agent `{exc.agent_id}`. "
                        f"Ask an admin to grant you access in {_app_name()}."
                    ),
                    bot_name=bot_name, is_direct=is_direct,
                ), final=True,
            )
            return
        except Exception as exc:
            logger.warning("Webex threaded stream dispatch failed (type=%s)", type(exc).__name__)
            delivery.publish(
                _bounded_agent_reply(
                    agent_name,
                    "I could not complete the request. Please try again.",
                    bot_name=bot_name, is_direct=is_direct,
                ), final=True,
            )
            return

        final_markdown = proposal.message() or accumulated.strip() or "Done."
        webex_markdown = format_webex_markdown(final_markdown)
        feedback_hint = feedback_hint and proposal.review is None
        oversized = _reply_exceeds_limit(
            agent_name, webex_markdown, bot_name=bot_name, is_direct=is_direct, feedback_hint=feedback_hint,
        )
        if oversized and proposal.review is not None:
            webex_markdown = "The change is too large to review in Webex. No change was applied."
            oversized = False
        if not oversized:
            delivered = delivery.publish(_bounded_agent_reply(
                agent_name, webex_markdown, bot_name=bot_name, is_direct=is_direct, feedback_hint=feedback_hint,
            ), final=True)
        # Save the complete turn before advertising a browser link. Delivery and
        # Webex truncation do not change the content stored through the scoped BFF.
        saved = self._record_message_turns(
            conversation_id=conversation_id,
            space_id=space_id,
            room_id=room_id,
            parent_id=parent_id,
            message_id=message_id,
            agent_id=agent_id,
            is_direct=is_direct,
            response_time_ms=int((time.monotonic() - t0) * 1000),
            bearer_token=obo_token,
            user_content=None if resume else text,
            assistant_content="Change review sent in this Webex thread." if proposal.review is not None else final_markdown,
        )
        if oversized:
            url = _public_conversation_url(conversation_id) if saved else None
            if url:
                notice = f"\n\n[View full response in {_app_name()}]({url})"
            else:
                notice = "\n\n_Response truncated. The full-response link is unavailable._"
            delivered = delivery.publish(_bounded_agent_reply(
                agent_name, webex_markdown, bot_name=bot_name, is_direct=is_direct,
                feedback_hint=feedback_hint, notice=notice,
            ), final=True)

        if (finished and delivered and saved and bot_id and accumulated.strip() and proposal.review is None
                and feedback_cards_enabled()):
            try:
                self._webex_api.create_message(
                    room_id=room_id, parent_id=parent_id, attachments=[feedback_card(message_id)],
                    markdown=f"Rate this answer in a Webex client that supports cards.{_BOT_REPLY_MARKER}",
                )
            except (httpx.HTTPError, ValueError) as exc:
                logger.warning("Webex feedback card unavailable (type=%s)", type(exc).__name__)

    def _record_message_turns(
        self,
        *,
        conversation_id: str,
        space_id: str,
        room_id: str,
        parent_id: str,
        message_id: str,
        agent_id: str,
        is_direct: bool = False,
        response_time_ms: int | None = None,
        bearer_token: str | None = None,
        user_content: str | None = "",
        assistant_content: str = "",
    ) -> bool:
        """Persist full turns for browser viewing, retaining existing IDs and metadata."""
        link_meta: dict[str, object] = {
            "source": "webex",
            "agent_id": agent_id,
            "webex_space_id": space_id,
            "webex_room_id": room_id,
            "webex_thread_parent_id": parent_id,
            "webex_message_id": message_id,
            "webex_is_direct": is_direct,
        }
        base_id = f"webex-{conversation_id}-{message_id}"

        try:
            if user_content is not None:
                self._sse_client.add_message(
                    conversation_id=conversation_id,
                    message_id=f"{base_id}-user",
                    role="user",
                    content=user_content,
                    metadata={**link_meta, "turn_id": f"{message_id}-user"},
                    bearer_token=bearer_token,
                )
            self._sse_client.add_message(
                conversation_id=conversation_id,
                message_id=f"{base_id}-assistant",
                role="assistant",
                content=assistant_content,
                metadata={
                    **link_meta,
                    "turn_id": f"{message_id}-assistant",
                    "is_final": True,
                    **({"latency_ms": response_time_ms} if response_time_ms is not None else {}),
                },
                bearer_token=bearer_token,
            )
            return True
        except (httpx.HTTPError, RuntimeError, ValueError):
            logger.warning("Failed to record Webex message turns for conversation=%s", conversation_id)
            return False


def _thread_refs(event: dict[str, Any]) -> tuple[str | None, str | None]:
    data = event.get("data") if isinstance(event.get("data"), dict) else event
    room_id = data.get("webexRoomId") or data.get("publicRoomId")
    parent_id = data.get("id") or data.get("messageId")
    return (
        str(room_id).strip() if isinstance(room_id, str) and room_id.strip() else None,
        str(parent_id).strip() if isinstance(parent_id, str) and parent_id.strip() else None,
    )


def _person_ref(event: dict[str, Any]) -> str | None:
    data = event.get("data") if isinstance(event.get("data"), dict) else event
    person_id = data.get("personId") or data.get("person_id") or event.get("personId")
    return str(person_id).strip() if isinstance(person_id, str) and person_id.strip() else None


def _markdown_for_result(result: WebexMessageResult) -> str | None:
    parts: list[str] = []
    if result.deny_message:
        parts.append(result.deny_message)
    elif result.reason_code:
        parts.append(FRIENDLY_REASON_MESSAGES.get(result.reason_code, GENERIC_REQUEST_DENIED_MESSAGE))
    if result.linking_url:
        parts.append(f"Link your account: {result.linking_url}")
    return "\n\n".join(parts) if parts else None


def _linking_card(app_name: str, linking_url: str | None) -> dict[str, Any]:
    return {
        "contentType": "application/vnd.microsoft.card.adaptive",
        "content": {
            "$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
            "type": "AdaptiveCard",
            "version": "1.3",
            "body": [
                {
                    "type": "TextBlock",
                    "text": f"Link {app_name} to Webex",
                    "weight": "Bolder",
                    "size": "Medium",
                    "wrap": True,
                },
                {
                    "type": "TextBlock",
                    "text": f"Verify your identity to interface with {app_name} agents.",
                    "wrap": True,
                },
                {
                    "type": "TextBlock",
                    "text": "This link expires in 10 minutes.",
                    "isSubtle": True,
                    "wrap": True,
                },
            ],
            "actions": [
                {
                    "type": "Action.OpenUrl",
                    "title": "Link with SSO",
                    "url": linking_url or "",
                }
            ],
        },
    }


def _message_created_at(message: dict[str, Any]) -> float | None:
    raw = message.get("created") or message.get("createdAt") or message.get("created_at")
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        return datetime.fromisoformat(raw.strip().replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def _looks_like_linking_message(message: dict[str, Any], *, app_name: str) -> bool:
    expected_title = f"Link {app_name} to Webex"
    markdown = str(message.get("markdown") or message.get("text") or "")
    if expected_title in markdown or f"Link your {app_name} account to Webex" in markdown:
        return True

    attachments = message.get("attachments")
    if not isinstance(attachments, list):
        return False
    for attachment in attachments:
        if not isinstance(attachment, dict):
            continue
        content = attachment.get("content")
        if not isinstance(content, dict):
            continue
        if _card_contains_text(content.get("body"), expected_title):
            return True
        if _card_contains_text(content.get("actions"), "Link with SSO"):
            return True
    return False


def _card_contains_text(value: object, expected: str) -> bool:
    if isinstance(value, str):
        return expected in value
    if isinstance(value, dict):
        return any(_card_contains_text(child, expected) for child in value.values())
    if isinstance(value, list):
        return any(_card_contains_text(child, expected) for child in value)
    return False


def _app_name() -> str:
    return os.environ.get("APP_NAME", "CAIPE").strip() or "CAIPE"


# Stable marker identifying bot-authored replies, independent of APP_NAME so
# renaming the deployment does not orphan the recognition of older replies
# already posted to a Webex thread.
_BOT_REPLY_MARKER = "​<!-- caipe-agent-reply -->"


def _reply_bot_name(bot_id: str) -> str:
    bot = configured_webex_bot(bot_id) if bot_id else None
    if bot is None:
        return _app_name()
    # Catalog labels may include an email for administrators; the footer uses
    # only the display name users mention in Webex.
    return re.sub(r"\s+\([^()\s@]+@[^()\s]+\)$", "", bot.name).strip() or _app_name()


def _agent_reply_markdown(
    agent_name: str, body: str, *, bot_name: str, is_direct: bool = False, feedback_hint: bool = False
) -> str:
    content = body.strip() or "Done."
    return content + _agent_reply_footer(agent_name, bot_name=bot_name, is_direct=is_direct, feedback_hint=feedback_hint)


def _agent_reply_footer(
    agent_name: str, *, bot_name: str, is_direct: bool = False, feedback_hint: bool = False,
) -> str:
    footer = f"Agent: {' '.join(agent_name.split()) or 'Assistant'}"
    if not is_direct:
        footer += f" • **Mention @{bot_name} to continue**"
    if feedback_hint:
        mention = f" mentioning @{bot_name}" if not is_direct else ""
        footer += f"\n\nFor feedback, reply in this thread{mention} with `correction: …` or `👎 …`."
    return f"\n\n{footer}{_BOT_REPLY_MARKER}"


def _reply_exceeds_limit(
    agent_name: str, body: str, *, bot_name: str, is_direct: bool = False, feedback_hint: bool = False,
) -> bool:
    reply = _agent_reply_markdown(agent_name, body, bot_name=bot_name, is_direct=is_direct, feedback_hint=feedback_hint)
    return len(reply.encode("utf-8")) > WEBEX_MESSAGE_MAX_BYTES


def _bounded_agent_reply(
    agent_name: str, body: str, *, bot_name: str, is_direct: bool = False,
    feedback_hint: bool = False,
    notice: str = "\n\n_Response truncated._",
) -> str:
    return bounded_markdown(
        body,
        footer=_agent_reply_footer(agent_name, bot_name=bot_name, is_direct=is_direct, feedback_hint=feedback_hint),
        notice=notice,
        preserve_line_boundaries=True,
        preserve_block_boundaries=True,
    )


def _public_conversation_url(conversation_id: str) -> str | None:
    # These are operator-configured public origins. Never expose the internal
    # CAIPE_API_URL or include the caller's OBO token in a browser link.
    base = (os.environ.get("CAIPE_UI_BASE_URL") or os.environ.get("WEBEX_LINKING_BASE_URL") or "").strip().rstrip("/")
    try:
        parts = urlsplit(base)
        # Accessing port validates malformed/non-numeric port declarations.
        _ = parts.port
        if (
            parts.scheme not in {"https", "http"} or not parts.hostname
            or parts.username or parts.password or parts.query or parts.fragment
            or any(character.isspace() for character in base)
        ):
            return None
    except ValueError:
        return None
    url = f"{base}/chat/{quote(conversation_id, safe='')}".replace("(", "%28").replace(")", "%29")
    return url if len(url.encode("utf-8")) <= 2048 else None


def _message_with_thread_context(
    webex_api: WebexApiProtocol,
    *,
    room_id: str,
    parent_id: str,
    message_id: str,
    text: str,
    bot_name: str | None = None,
) -> str:
    if os.environ.get("WEBEX_THREAD_CONTEXT_ENABLED", "true").strip().lower() in {
        "false",
        "0",
        "no",
        "off",
    }:
        return text

    try:
        context_messages = _load_thread_context_messages(
            webex_api,
            room_id=room_id,
            parent_id=parent_id,
            message_id=message_id,
            max_messages=_thread_context_max_messages(),
        )
    except Exception as exc:  # noqa: BLE001 - context is optional; dispatch should continue.
        logger.warning("Unable to load Webex thread context (type=%s)", type(exc).__name__)
        return text

    formatted_context = _format_thread_context(context_messages, bot_name=bot_name)
    if not formatted_context:
        return text
    return (
        "Webex thread context (oldest to newest, excluding the current request):\n"
        f"{formatted_context}\n\n"
        "Current Webex request:\n"
        f"{text}"
    )


def _load_thread_context_messages(
    webex_api: WebexApiProtocol,
    *,
    room_id: str,
    parent_id: str,
    message_id: str,
    max_messages: int,
) -> list[dict[str, Any]]:
    messages: list[dict[str, Any]] = []
    remaining = max_messages
    if parent_id != message_id:
        try:
            root = webex_api.get_message(message_id=parent_id)
        except httpx.HTTPError as exc:
            logger.warning(
                "Unable to load Webex thread parent (type=%s); continuing with replies",
                type(exc).__name__,
            )
        else:
            if root:
                messages.append(root)
                remaining -= 1

    if remaining > 0:
        try:
            replies = webex_api.list_messages(
                room_id=room_id,
                parent_id=parent_id,
                before_message_id=message_id,
                max_messages=remaining,
            )
        except httpx.HTTPError as exc:
            logger.warning(
                "Unable to load Webex thread replies (type=%s); retaining available context",
                type(exc).__name__,
            )
        else:
            messages.extend(reversed(replies))
    return [message for message in messages if message.get("id") != message_id]


def _format_thread_context(messages: list[dict[str, Any]], *, bot_name: str | None = None) -> str:
    max_chars = _thread_context_max_chars()
    lines: list[str] = []
    used_chars = 0
    for message in messages:
        if _is_webex_bot_reply(message):
            continue
        text = _message_text(message)
        if not text or _webex_prompt_decision(text, _app_name()):
            continue
        if parse_thread_feedback(text, bot_name or _app_name()) is not None:
            continue
        author = _message_author(message)
        line = f"- {author}: {text}"
        if used_chars + len(line) > max_chars:
            remaining = max_chars - used_chars
            if remaining <= 0:
                break
            line = line[:remaining].rstrip()
        lines.append(line)
        used_chars += len(line)
        if used_chars >= max_chars:
            break
    return "\n".join(lines)


def _webex_prompt_decision(text: str, bot_name: str) -> tuple[str, str] | None:
    name = re.escape(bot_name)
    candidate = re.sub(rf"^(?:@?{name}|@\S+)\s+", "", text.strip(), count=1, flags=re.IGNORECASE)
    return parse_prompt_decision(candidate)


def _message_text(message: dict[str, Any]) -> str:
    raw = message.get("text") or message.get("markdown") or ""
    return " ".join(str(raw).split())


def _is_webex_bot_reply(message: dict[str, Any]) -> bool:
    raw = str(message.get("markdown") or message.get("text") or "")
    if _BOT_REPLY_MARKER in raw:
        return True
    # Pre-upgrade replies lack the marker entirely — fall back to the old
    # APP_NAME-dependent pattern so they're still recognized during the
    # transition to marker-based detection.
    return f"Mention @{_app_name()} to continue" in raw


def _message_author(message: dict[str, Any]) -> str:
    for key in ("personEmail", "personDisplayName", "personId"):
        value = message.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return "unknown"


def _thread_context_max_messages() -> int:
    try:
        return max(1, int(os.environ.get("WEBEX_THREAD_CONTEXT_MAX_MESSAGES", "10")))
    except ValueError:
        return 10


def _thread_context_max_chars() -> int:
    try:
        return max(200, int(os.environ.get("WEBEX_THREAD_CONTEXT_MAX_CHARS", "4000")))
    except ValueError:
        return 4000
