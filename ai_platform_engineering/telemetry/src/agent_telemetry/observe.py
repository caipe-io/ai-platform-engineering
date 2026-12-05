"""Map CAIPE's execution metadata to Observe and OpenTelemetry GenAI spans."""

from typing import Any

from ioa_observe.sdk.tracing import normalize_span_attributes
from ioa_observe.sdk.utils.const import (
    OBSERVE_AGENT_SPAN_ID,
    OBSERVE_AGENT_TRACE_ID,
    OBSERVE_ENTITY_NAME,
    OBSERVE_SPAN_KIND,
    ObserveSpanKindValues,
)
from opentelemetry.trace import Span, format_span_id, format_trace_id

_OPERATIONS = {
    "agent": ("invoke_agent", "gen_ai.agent.name"),
    "tool": ("execute_tool", "gen_ai.tool.name"),
    "chat": ("chat", "gen_ai.request.model"),
}


def agent_link(span: Span) -> dict[str, str]:
    context = span.get_span_context()
    return {
        OBSERVE_AGENT_SPAN_ID: format_span_id(context.span_id),
        OBSERVE_AGENT_TRACE_ID: format_trace_id(context.trace_id),
    }


def span_attributes(name: str, kind: str | None, attributes: dict[str, Any]) -> dict[str, Any]:
    values = {**attributes, OBSERVE_ENTITY_NAME: name}
    if kind in _OPERATIONS:
        operation, name_key = _OPERATIONS[kind]
        values["gen_ai.operation.name"] = operation
        values.setdefault(name_key, name)
    if kind in {"agent", "tool"}:
        values[OBSERVE_SPAN_KIND] = ObserveSpanKindValues(kind).value
    # The SDK normalizer adds the canonical conversation identifier from the
    # Scope session ID while preserving Scope's existing correlation attributes.
    return normalize_span_attributes(values)
