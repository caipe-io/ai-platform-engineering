"""AG-UI protocol stream encoder for dynamic agents.

Produces **AG-UI protocol format** SSE frames. Composes a
``LangGraphStreamHelper`` for chunk parsing and namespace correlation.
Owns AG-UI-specific state (``_active_message_ids`` for
TEXT_MESSAGE_START/END pairing, ``_last_emitted_namespace`` for
change-based NAMESPACE_CONTEXT emission).

Wire format examples::

    event: RUN_STARTED\\ndata: {"type":"RUN_STARTED","runId":"...","threadId":"..."}\\n\\n
    event: TEXT_MESSAGE_START\\ndata: {"type":"TEXT_MESSAGE_START","messageId":"..."}\\n\\n
    event: TEXT_MESSAGE_CONTENT\\ndata: {"type":"TEXT_MESSAGE_CONTENT",...}\\n\\n
    event: TOOL_CALL_START\\ndata: {"type":"TOOL_CALL_START","toolCallId":"...",...}\\n\\n
    event: TOOL_CALL_ARGS\\ndata: {"type":"TOOL_CALL_ARGS","toolCallId":"...","delta":"..."}\\n\\n
    event: TOOL_CALL_END\\ndata: {"type":"TOOL_CALL_END","toolCallId":"..."}\\n\\n
    event: RUN_FINISHED\\ndata: {"type":"RUN_FINISHED","runId":"...","threadId":"..."}\\n\\n

Self-contained — builds AG-UI SSE frames directly with plain dicts.
No dependency on ``ai_platform_engineering.utils.agui``.
"""

import json
import logging
import time
from collections.abc import Callable
from typing import Any, cast
from uuid import uuid4

from dynamic_agents.services.context_usage import CONTEXT_USAGE_EVENT
from dynamic_agents.services.platform_mcp import (
    platform_proposal_stream_result,
    platform_tool_stream_approvals,
    platform_tool_stream_args,
    platform_tool_stream_content,
)
from dynamic_agents.services.platform_review import PLATFORM_REVIEW_RESOLUTION
from dynamic_agents.services.stream_encoders import FrameT, StreamEncoder
from dynamic_agents.services.stream_encoders.langgraph_helpers import (
    LangGraphStreamHelper,
    normalize_tool_message_content,
    tool_result_was_rejected,
    truncate_tool_result,
)
from dynamic_agents.services.structured_response import STRUCTURED_OUTPUT_EVENT
from dynamic_agents.services.subagent_dispatch import child_tool_update

logger = logging.getLogger(__name__)


# ═══════════════════════════════════════════════════════════════
# AG-UI SSE helpers
# ═══════════════════════════════════════════════════════════════


def _ts() -> float:
    """Current Unix timestamp."""
    return time.time()


def _new_id(prefix: str = "") -> str:
    """Generate a prefixed UUID4."""
    return f"{prefix}{uuid4()}"


def _sse_frame(event_type: str, data: dict[str, Any]) -> str:
    """Build an AG-UI SSE frame from event type and payload dict.

    The ``type`` field in data must already be set to the AG-UI event type.
    """
    raw = json.dumps(data, ensure_ascii=False)
    if "\n" in raw:
        data_lines = "\n".join(f"data: {line}" for line in raw.split("\n"))
    else:
        data_lines = f"data: {raw}"
    return f"event: {event_type}\n{data_lines}\n\n"


def _namespace_key(namespace: tuple[str, ...]) -> str:
    """Return a stable dict key for a namespace tuple."""
    return namespace[0] if namespace else ""


# ═══════════════════════════════════════════════════════════════
# AGUIStreamEncoder
# ═══════════════════════════════════════════════════════════════


class AGUIStreamEncoder(StreamEncoder[FrameT]):
    """Encodes LangGraph stream chunks to AG-UI protocol SSE format.

    Builds AG-UI events as plain dicts and serializes them directly.

    AG-UI-specific state:
    - ``_active_message_ids``: tracks open TEXT_MESSAGE per namespace key
      for proper START/END pairing.
    - ``_last_emitted_namespace``: tracks the most recently emitted
      NAMESPACE_CONTEXT to avoid redundant emissions and ensure correct
      attribution when concurrent subagent events interleave.
    """

    def __init__(self, frame_builder: Callable[[str, dict[str, Any]], FrameT] | None = None) -> None:
        self._frame = frame_builder or cast(Callable[[str, dict[str, Any]], FrameT], _sse_frame)
        self._helper = LangGraphStreamHelper()
        self._active_message_ids: dict[str, str | None] = {}
        self._last_emitted_namespace: tuple[str, ...] = ()
        self._run_id: str = ""
        self._thread_id: str = ""

    # ── Core lifecycle ────────────────────────────────────

    def on_run_start(self, run_id: str, thread_id: str) -> list[FrameT]:
        self._run_id = run_id
        self._thread_id = thread_id
        return [
            self._frame(
                "RUN_STARTED",
                {
                    "type": "RUN_STARTED",
                    "runId": run_id,
                    "threadId": thread_id,
                    "timestamp": _ts(),
                },
            )
        ]

    def on_chunk(self, chunk: tuple) -> list[FrameT]:
        namespace, mode, data = self._helper.parse_chunk(chunk)
        if mode == "tasks":
            return []

        correlated_ns = self._helper.correlate_namespace(namespace)

        if mode == "messages":
            return self._handle_messages(data, correlated_ns)
        if mode == "updates":
            return self._handle_updates(data, correlated_ns)
        if mode == "custom":
            return self._handle_custom(data, correlated_ns)
        return []

    def _handle_custom(
        self,
        data: Any,
        namespace: tuple[str, ...],
    ) -> list[FrameT]:
        """Encode transport-neutral runtime signals as AG-UI custom events."""
        data, namespace = self._helper.normalize_remote_output(data, namespace)
        if isinstance(data, dict) and data.get("type") == "harness_subagent":
            update = child_tool_update(data)
            return self._handle_updates(update, namespace) if update else [self._frame("CUSTOM", {
                "type": "CUSTOM", "name": "HARNESS_SUBAGENT", "value": data, "timestamp": _ts(),
            })]
        if isinstance(data, dict) and data.get("type") == STRUCTURED_OUTPUT_EVENT:
            if isinstance(data.get("payload"), dict):
                return self.on_structured_output(data["payload"], data.get("schema_id"))
            return []
        if isinstance(data, dict) and data.get("type") == "tool_output":
            return [self._frame("CUSTOM", {
                "type": "CUSTOM", "name": "TOOL_OUTPUT",
                "value": {**data, "namespace": list(namespace)}, "timestamp": _ts(),
            })]
        if not isinstance(data, dict) or data.get("type") != CONTEXT_USAGE_EVENT:
            return []

        value = {key: item for key, item in data.items() if key != "type"}
        value["namespace"] = list(namespace)
        return [
            self._frame(
                "CUSTOM",
                {
                    "type": "CUSTOM",
                    "name": "CONTEXT_USAGE",
                    "value": value,
                    "timestamp": _ts(),
                },
            )
        ]

    def on_stream_end(self) -> list[FrameT]:
        """Close any still-open text messages."""
        frames: list[FrameT] = []
        for ns_key, msg_id in self._active_message_ids.items():
            if msg_id is not None:
                frames.append(
                    self._frame(
                        "TEXT_MESSAGE_END",
                        {
                            "type": "TEXT_MESSAGE_END",
                            "messageId": msg_id,
                            "timestamp": _ts(),
                        },
                    )
                )
                self._active_message_ids[ns_key] = None
        return frames

    def on_run_finish(self, run_id: str, thread_id: str) -> list[FrameT]:
        return [
            self._frame(
                "RUN_FINISHED",
                {
                    "type": "RUN_FINISHED",
                    "runId": run_id,
                    "threadId": thread_id,
                    "outcome": "success",
                    "timestamp": _ts(),
                },
            )
        ]

    def on_run_error(self, message: str, code: str | None = None) -> list[FrameT]:
        data: dict[str, Any] = {
            "type": "RUN_ERROR",
            "message": message,
            "timestamp": _ts(),
        }
        if code is not None:
            data["code"] = code
        return [self._frame("RUN_ERROR", data)]

    def on_warning(self, message: str) -> list[FrameT]:
        return [
            self._frame(
                "CUSTOM",
                {
                    "type": "CUSTOM",
                    "name": "WARNING",
                    "value": {"message": message, "namespace": []},
                    "timestamp": _ts(),
                },
            )
        ]

    def on_structured_output(self, payload: dict[str, Any], schema_id: str | None = None) -> list[FrameT]:
        """Emit the same domain payload through the AG-UI custom event contract."""
        super().on_structured_output(payload, schema_id)
        return [self._frame("CUSTOM", {
            "type": "CUSTOM",
            "name": "STRUCTURED_OUTPUT",
            "value": {"payload": payload, "schema_id": schema_id},
            "timestamp": _ts(),
        })]

    def on_input_required(
        self,
        interrupt_id: str,
        interrupt_type: str,
        prompt: str,
        fields: list[dict[str, Any]],
        agent: str,
        tool_name: str | None = None,
        tool_args: dict[str, Any] | None = None,
        allowed_decisions: list[str] | None = None,
        tool_approvals: list[dict[str, Any]] | None = None,
    ) -> list[FrameT]:
        """Emit RUN_FINISHED with outcome ``"interrupt"`` per the AG-UI spec.

        The interrupt payload carries metadata so the UI can render the
        appropriate HITL component.  Because this *is* the RUN_FINISHED frame,
        the caller must **not** call ``on_run_finish`` afterwards.
        """
        if interrupt_type == "tool_approval":
            payload: dict[str, Any] = {
                "tool_name": tool_name,
                "tool_args": platform_tool_stream_args(tool_name, tool_args),
                "allowed_decisions": allowed_decisions or ["approve", "edit", "reject"],
                "agent": agent,
            }
            if tool_approvals and len(tool_approvals) > 1:
                payload["tool_approvals"] = platform_tool_stream_approvals(tool_approvals)
            reason = "tool_approval"
        else:
            payload = {
                "prompt": prompt,
                "fields": fields,
                "agent": agent,
            }
            reason = "human_input"

        return [
            self._frame(
                "RUN_FINISHED",
                {
                    "type": "RUN_FINISHED",
                    "runId": self._run_id,
                    "threadId": self._thread_id,
                    "outcome": "interrupt",
                    "interrupt": {
                        "id": interrupt_id,
                        "reason": reason,
                        "payload": payload,
                    },
                    "timestamp": _ts(),
                },
            )
        ]

    # ── Content retrieval ─────────────────────────────────

    def get_accumulated_content(self) -> str:
        return self._helper.get_accumulated_content()

    def get_thinking_content(self) -> str:
        return self._helper.get_thinking_content()

    # ── Namespace tracking ────────────────────────────────

    def _emit_namespace_if_changed(self, namespace: tuple[str, ...]) -> list[FrameT]:
        """Emit NAMESPACE_CONTEXT only when the namespace has changed.

        Tracks ``_last_emitted_namespace`` to avoid redundant emissions.
        This ensures correct attribution when concurrent subagent events
        interleave on a single SSE connection — the client updates its
        ``currentNamespace`` state from these events.
        """
        if namespace == self._last_emitted_namespace:
            return []
        self._last_emitted_namespace = namespace
        return [
            self._frame(
                "CUSTOM",
                {
                    "type": "CUSTOM",
                    "name": "NAMESPACE_CONTEXT",
                    "value": {"namespace": list(namespace)},
                    "timestamp": _ts(),
                },
            )
        ]

    # ── Private: messages mode ────────────────────────────

    def _handle_messages(
        self,
        data: Any,
        namespace: tuple[str, ...],
    ) -> list[FrameT]:
        """Handle 'messages' mode chunks -> AG-UI text content events.

        Emits TEXT_MESSAGE_START on the first content chunk for each
        namespace, TEXT_MESSAGE_CONTENT for each subsequent token.
        TEXT_MESSAGE_END is emitted in ``on_stream_end()`` or when an
        updates chunk arrives (see ``_handle_updates``).
        """
        if not isinstance(data, tuple) or len(data) != 2:
            return []

        msg_chunk, metadata = data

        if LangGraphStreamHelper.is_summarization_chunk(msg_chunk, metadata):
            return []

        if LangGraphStreamHelper.is_tool_message(msg_chunk):
            return []
        if LangGraphStreamHelper.has_tool_calls(msg_chunk):
            return []

        content = LangGraphStreamHelper.extract_content(msg_chunk)
        if not content:
            return []

        self._helper.accumulate_content(content, namespace)

        ns_key = _namespace_key(namespace)
        frames: list[FrameT] = []

        # Emit TEXT_MESSAGE_START the first time we see content for this namespace
        if self._active_message_ids.get(ns_key) is None:
            message_id = _new_id("msg-")
            self._active_message_ids[ns_key] = message_id
            frames.extend(self._emit_namespace_if_changed(namespace))
            frames.append(
                self._frame(
                    "TEXT_MESSAGE_START",
                    {
                        "type": "TEXT_MESSAGE_START",
                        "messageId": message_id,
                        "role": "assistant",
                        "timestamp": _ts(),
                    },
                )
            )

        message_id = self._active_message_ids[ns_key]  # type: ignore[assignment]
        frames.extend(self._emit_namespace_if_changed(namespace))
        frames.append(
            self._frame(
                "TEXT_MESSAGE_CONTENT",
                {
                    "type": "TEXT_MESSAGE_CONTENT",
                    "messageId": message_id,
                    "delta": content,
                    "timestamp": _ts(),
                },
            )
        )
        return frames

    # ── Private: updates mode ─────────────────────────────

    def _handle_updates(
        self,
        data: Any,
        namespace: tuple[str, ...],
    ) -> list[FrameT]:
        """Handle 'updates' mode chunks -> AG-UI tool events.

        Also closes any open TEXT_MESSAGE for this namespace when an
        updates chunk arrives (tool invocations interrupt the text stream).
        """
        results: list[FrameT] = []

        if not isinstance(data, dict):
            return results

        ns_key = _namespace_key(namespace)

        # Close any open text message for this namespace before tool events
        if self._active_message_ids.get(ns_key) is not None:
            results.append(
                self._frame(
                    "TEXT_MESSAGE_END",
                    {
                        "type": "TEXT_MESSAGE_END",
                        "messageId": self._active_message_ids[ns_key],
                        "timestamp": _ts(),
                    },
                )
            )
            self._active_message_ids[ns_key] = None

        for _node_name, node_data in data.items():
            if not isinstance(node_data, dict):
                continue

            messages = node_data.get("messages", [])
            if not isinstance(messages, list):
                continue

            # ── Pre-scan: identify rejected tool_call_ids ──────────────────
            # LangGraph quirk: when a tool call is rejected via HITL
            # (HumanInTheLoopMiddleware), the resume stream re-emits the
            # original AIMessage (with tool_calls) AND a ToolMessage containing
            # the rejection text — all in the same "updates" chunk.
            # We suppress ALL tool events (START, ARGS, END) for rejected tools
            # because:
            #   1. The tool was already shown in the pre-interrupt stream
            #   2. The tool never actually executed — showing it as "completed"
            #      would be misleading
            #   3. AG-UI has no "tool_rejected" event; TOOL_CALL_END implies
            #      successful completion
            # The LLM still receives the rejection ToolMessage in its context,
            # so it knows the tool was blocked and can respond accordingly.
            rejected_tool_call_ids: set[str] = set()
            for msg in messages:
                tc_id = getattr(msg, "tool_call_id", None)
                if tc_id and tool_result_was_rejected(msg):
                    rejected_tool_call_ids.add(tc_id)

            for msg in messages:
                # Handle AIMessage with tool_calls
                tool_calls = getattr(msg, "tool_calls", None)
                if tool_calls:
                    for tc in tool_calls:
                        tc_info = LangGraphStreamHelper.extract_tool_call(tc)
                        tool_name = tc_info["name"]
                        tool_call_id = tc_info["id"]
                        args = platform_tool_stream_args(tool_name, tc_info["args"])

                        # Skip rejected tools (see pre-scan comment above)
                        if tool_call_id in rejected_tool_call_ids:
                            logger.debug(
                                f"[sse:TOOL_CALL_START] SUPPRESSED (rejected) {tool_name} id={tool_call_id[:8]}..."
                            )
                            continue

                        logger.debug(f"[sse:TOOL_CALL_START] {tool_name} id={tool_call_id[:8]}... ns={namespace}")
                        self._helper.reset_accumulated_content(namespace)
                        results.extend(self._emit_namespace_if_changed(namespace))
                        results.append(
                            self._frame(
                                "TOOL_CALL_START",
                                {
                                    "type": "TOOL_CALL_START",
                                    "toolCallId": tool_call_id,
                                    "toolCallName": tool_name,
                                    "timestamp": _ts(),
                                },
                            )
                        )
                        results.append(
                            self._frame(
                                "TOOL_CALL_ARGS",
                                {
                                    "type": "TOOL_CALL_ARGS",
                                    "toolCallId": tool_call_id,
                                    "delta": json.dumps(args),
                                    "timestamp": _ts(),
                                },
                            )
                        )

                # Handle ToolMessage (tool results)
                tool_call_id = getattr(msg, "tool_call_id", None)
                if tool_call_id and not getattr(msg, "additional_kwargs", {}).get(PLATFORM_REVIEW_RESOLUTION):
                    # Skip rejected tools — already suppressed above
                    if tool_call_id in rejected_tool_call_ids:
                        logger.debug(f"[sse:TOOL_CALL_END] SUPPRESSED (rejected) id={tool_call_id[:8]}...")
                        continue

                    # ToolMessage.content can be str OR list[dict | str] (LangChain
                    # >= 0.3). Bedrock and many MCP tools return list-of-blocks.
                    # Normalise so the UI receives the tool's textual response
                    # regardless of LLM transport (kept in lockstep with the
                    # custom_sse encoder).
                    raw_content = getattr(msg, "content", "")
                    content = platform_tool_stream_content(msg, normalize_tool_message_content(raw_content))
                    error = None
                    if content.startswith("ERROR: "):
                        error = content

                    logger.debug(f"[sse:TOOL_CALL_END] id={tool_call_id[:8]}... ns={namespace} error={bool(error)}")
                    results.extend(self._emit_namespace_if_changed(namespace))

                    # Emit TOOL_CALL_RESULT with the content (errors have "ERROR:" prefix)
                    stream_result = platform_proposal_stream_result(msg, namespace) or truncate_tool_result(content)
                    if stream_result:
                        results.append(
                            self._frame(
                                "TOOL_CALL_RESULT",
                                {
                                    "type": "TOOL_CALL_RESULT",
                                    "message_id": getattr(msg, "id", tool_call_id),
                                    "tool_call_id": tool_call_id,
                                    "content": stream_result,
                                    "role": "tool",
                                    "timestamp": _ts(),
                                },
                            )
                        )

                    results.append(
                        self._frame(
                            "TOOL_CALL_END",
                            {
                                "type": "TOOL_CALL_END",
                                "toolCallId": tool_call_id,
                                "timestamp": _ts(),
                            },
                        )
                    )

        return results
