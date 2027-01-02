"""Custom SSE stream encoder for dynamic agents.

Produces the **old SSE format** that ``da-streaming-client.ts`` already
understands. Composes a ``LangGraphStreamHelper`` for chunk parsing and
namespace correlation. No protocol-specific state beyond what the helper
provides.

Wire format examples::

    event: content\\ndata: {"text": "hello", "namespace": []}\\n\\n
    event: tool_start\\ndata: {"tool_name": "search", "tool_call_id": "tc-1", ...}\\n\\n
    event: tool_end\\ndata: {"tool_call_id": "tc-1", "namespace": []}\\n\\n
    event: warning\\ndata: {"message": "...", "namespace": []}\\n\\n
    event: input_required\\ndata: {"interrupt_id": "...", ...}\\n\\n
    event: error\\ndata: {"error": "..."}\\n\\n
    event: done\\ndata: {}\\n\\n
"""

import json
import logging
from collections.abc import Callable
from typing import Any, cast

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
# SSE Frame Helper
# ═══════════════════════════════════════════════════════════════


def _sse_frame(event_type: str, data: dict[str, Any]) -> str:
    """Build a complete SSE frame string.

    Handles newlines in JSON data by splitting into multiple ``data:`` lines
    per the SSE spec. Extracted from the old ``chat.py::_encode_sse_data()``.

    Returns:
        ``"event: {type}\\ndata: {json}\\n\\n"``
    """
    raw = json.dumps(data)
    if "\n" in raw:
        lines = raw.split("\n")
        sse_data = "\n".join(f"data: {line}" for line in lines)
    else:
        sse_data = f"data: {raw}"
    return f"event: {event_type}\n{sse_data}\n\n"


# ═══════════════════════════════════════════════════════════════
# CustomStreamEncoder
# ═══════════════════════════════════════════════════════════════


class CustomStreamEncoder(StreamEncoder[FrameT]):
    """Encodes LangGraph stream chunks to the original custom SSE format.

    This encoder reproduces the exact wire format that the existing frontend
    (``da-streaming-client.ts``) expects. The old format used plain dicts with
    ``type``, ``data``, and ``namespace`` fields, formatted as SSE frames by
    ``chat.py``.
    """

    def __init__(self, frame_builder: Callable[[str, dict[str, Any]], FrameT] | None = None) -> None:
        self._frame = frame_builder or cast(Callable[[str, dict[str, Any]], FrameT], _sse_frame)
        self._helper = LangGraphStreamHelper()

    # ── Core lifecycle ────────────────────────────────────

    def on_run_start(self, run_id: str, thread_id: str) -> list[FrameT]:
        return []  # Old format has no run_started event

    def on_chunk(self, chunk: tuple) -> list[FrameT]:
        namespace, mode, data = self._helper.parse_chunk(chunk)
        if mode == "tasks":
            return []  # Helper already updated its namespace mapping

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
        """Encode transport-neutral runtime signals in the custom protocol."""
        data, namespace = self._helper.normalize_remote_output(data, namespace)
        if isinstance(data, dict) and data.get("type") == "harness_subagent":
            update = child_tool_update(data)
            return self._handle_updates(update, namespace) if update else [self._frame("subagent_event", data)]
        if isinstance(data, dict) and data.get("type") == STRUCTURED_OUTPUT_EVENT:
            if isinstance(data.get("payload"), dict):
                return self.on_structured_output(data["payload"], data.get("schema_id"))
            return []
        if isinstance(data, dict) and data.get("type") == "tool_output":
            return [self._frame("tool_output", {**data, "namespace": list(namespace)})]
        if not isinstance(data, dict) or data.get("type") != CONTEXT_USAGE_EVENT:
            return []

        payload = {key: item for key, item in data.items() if key != "type"}
        payload["namespace"] = list(namespace)
        return [self._frame(CONTEXT_USAGE_EVENT, payload)]

    def on_stream_end(self) -> list[FrameT]:
        return []  # No state to flush in custom format

    def on_run_finish(self, run_id: str, thread_id: str) -> list[FrameT]:
        return [self._frame("done", {})]

    def on_run_error(self, message: str, code: str | None = None) -> list[FrameT]:
        return [self._frame("error", {"error": message, **({"code": code} if code else {})})]

    def on_warning(self, message: str) -> list[FrameT]:
        return [self._frame("warning", {"message": message, "namespace": []})]

    def on_structured_output(
        self, payload: dict[str, Any], schema_id: str | None = None
    ) -> list[FrameT]:
        """Emit app-requested structured output before the terminal done event."""
        super().on_structured_output(payload, schema_id)
        return [
            self._frame(
                "structured_output",
                {
                    "payload": payload,
                    "schema_id": schema_id,
                },
            )
        ]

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
        payload: dict[str, Any] = {
            "type": interrupt_type,
            "interrupt_id": interrupt_id,
            "agent": agent,
        }
        if interrupt_type == "tool_approval":
            payload["tool_name"] = tool_name
            payload["tool_args"] = platform_tool_stream_args(tool_name, tool_args)
            payload["allowed_decisions"] = allowed_decisions or ["approve", "edit", "reject"]
            if tool_approvals and len(tool_approvals) > 1:
                payload["tool_approvals"] = platform_tool_stream_approvals(tool_approvals)
            payload["allowed_decisions"] = allowed_decisions or ["approve", "edit", "reject"]
        else:
            payload["prompt"] = prompt
            payload["fields"] = fields
        return [self._frame("input_required", payload)]

    # ── Content retrieval ─────────────────────────────────

    def get_accumulated_content(self) -> str:
        return self._helper.get_accumulated_content()

    def get_thinking_content(self) -> str:
        return self._helper.get_thinking_content()

    # ── Private: messages mode ────────────────────────────

    def _handle_messages(
        self,
        data: Any,
        namespace: tuple[str, ...],
    ) -> list[FrameT]:
        """Handle 'messages' mode chunks -> content events.

        Reproduces the old ``_handle_messages_chunk()`` behavior from
        ``stream_events.py`` (main branch): yields a single ``content``
        event per non-empty text chunk.
        """
        if not isinstance(data, tuple) or len(data) != 2:
            return []

        msg_chunk, metadata = data

        if LangGraphStreamHelper.is_summarization_chunk(msg_chunk, metadata):
            return []

        # Skip ToolMessage content (tool results, not for display)
        if LangGraphStreamHelper.is_tool_message(msg_chunk):
            return []

        # Skip if the chunk has tool_calls (invoking tools, not content)
        if LangGraphStreamHelper.has_tool_calls(msg_chunk):
            return []

        content = LangGraphStreamHelper.extract_content(msg_chunk)
        if not content:
            return []

        self._helper.accumulate_content(content, namespace)

        # Old format: event type "content", data wrapped as {"text": ..., "namespace": [...]}
        return [self._frame("content", {"text": content, "namespace": list(namespace)})]

    # ── Private: updates mode ─────────────────────────────

    def _handle_updates(
        self,
        data: Any,
        namespace: tuple[str, ...],
    ) -> list[FrameT]:
        """Handle 'updates' mode chunks -> tool events.

        Reproduces the old ``_handle_updates_chunk()`` behavior from
        ``stream_events.py`` (main branch).
        """
        results: list[FrameT] = []

        if not isinstance(data, dict):
            return results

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
            # We suppress ALL tool events (start, end) for rejected tools
            # because:
            #   1. The tool was already shown in the pre-interrupt stream
            #   2. The tool never actually executed — showing it as "completed"
            #      would be misleading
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
                            logger.debug(f"[sse:tool_start] SUPPRESSED (rejected) {tool_name} id={tool_call_id[:8]}...")
                            continue

                        logger.debug(f"[sse:tool_start] {tool_name} id={tool_call_id[:8]}... ns={namespace}")
                        self._helper.reset_accumulated_content(namespace)
                        results.append(
                            self._frame(
                                "tool_start",
                                {
                                    "tool_name": tool_name,
                                    "tool_call_id": tool_call_id,
                                    "args": args,
                                    "namespace": list(namespace),
                                },
                            )
                        )

                # Handle ToolMessage (tool results)
                tool_call_id = getattr(msg, "tool_call_id", None)
                if tool_call_id and not getattr(msg, "additional_kwargs", {}).get(PLATFORM_REVIEW_RESOLUTION):
                    # Skip rejected tools — already suppressed above
                    if tool_call_id in rejected_tool_call_ids:
                        logger.debug(f"[sse:tool_end] SUPPRESSED (rejected) id={tool_call_id[:8]}...")
                        continue

                    # Detect tool errors: wrap_tools_with_error_handling() returns
                    # "ERROR: ..." strings instead of raising exceptions.
                    # ToolMessage.content can be str OR list[dict | str] (LangChain
                    # >= 0.3) -- MCP tools that return TextContent items arrive as
                    # the list shape. Normalise first so downstream artifact-text
                    # scanners (e.g. the Webex thread map) see the tool's textual
                    # response regardless of LLM transport.
                    raw_content = getattr(msg, "content", "")
                    content = platform_tool_stream_content(msg, normalize_tool_message_content(raw_content))
                    error = None
                    if content.startswith("ERROR: "):
                        error = content

                    logger.debug(f"[sse:tool_end] id={tool_call_id[:8]}... ns={namespace} error={bool(error)}")
                    tool_end_data: dict[str, Any] = {
                        "tool_call_id": tool_call_id,
                        "namespace": list(namespace),
                    }
                    if error:
                        tool_end_data["error"] = error
                    elif stream_result := platform_proposal_stream_result(msg, namespace) or truncate_tool_result(content):
                        tool_end_data["result"] = stream_result
                    results.append(self._frame("tool_end", tool_end_data))

        return results
