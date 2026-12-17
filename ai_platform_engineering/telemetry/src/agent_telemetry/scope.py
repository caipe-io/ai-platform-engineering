"""Independent Scope export. Only explicitly selected metadata leaves this module."""

from __future__ import annotations

import asyncio
import logging
import os
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from functools import lru_cache
from typing import Any
from urllib.parse import urlsplit
from uuid import uuid4

from opentelemetry import trace
from opentelemetry.context import Context
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.trace.propagation.tracecontext import TraceContextTextMapPropagator

from .otlp import create_otlp_trace_provider

logger = logging.getLogger(__name__)
_current: ContextVar[ScopeRun | None] = ContextVar("scope_run", default=None)


@lru_cache(maxsize=1)
def _provider() -> TracerProvider | None:
    if os.getenv("SCOPE_TRACING_ENABLED", "false").strip().lower() not in {"true", "1", "yes", "on"}:
        return None
    endpoint = os.getenv("SCOPE_OTLP_ENDPOINT", "").rstrip("/")
    try:
        url = urlsplit(endpoint)
    except ValueError:
        logger.warning("Scope tracing disabled: invalid endpoint URL")
        return None
    if url.scheme not in {"http", "https"} or not url.hostname or url.username or url.password or url.query or url.fragment:
        logger.warning("Scope tracing disabled: SCOPE_OTLP_ENDPOINT must be an HTTP(S) base URL without credentials")
        return None
    try:
        service_name = os.getenv("SCOPE_SERVICE_NAME", "agent-runtime").strip() or "agent-runtime"
        return create_otlp_trace_provider(endpoint, service_name)
    except Exception:  # Telemetry setup must not affect agent availability.
        logger.warning("Scope tracing initialization failed", exc_info=False)
        return None


class ScopeRun:
    def __init__(self, provider: TracerProvider, agent_id: str, conversation_id: str,
                 run_id: str, traceparent: str | None, canonical_tools: bool) -> None:
        # The SDK loads only for opted-in Scope runs. Its process-wide
        # initializer is unnecessary for the span schema and normalizer.
        from . import observe

        self._observe = observe
        self.tracer = provider.get_tracer("agent-telemetry.scope")
        self.attributes = {
            "application_id": str(provider.resource.attributes["service.name"]),
            "session.id": run_id,
            "agent_id": agent_id,
            "conversation.id": conversation_id,
        }
        self.status = "completed"
        self.canonical_tools = canonical_tools
        self._lock = threading.Lock()
        self._operations: dict[str, trace.Span] = {}
        self._closed = False
        parent = Context()
        if traceparent:
            parent = TraceContextTextMapPropagator().extract({"traceparent": traceparent}, context=parent)
        self.agent = self.tracer.start_span(
            f"{agent_id}.agent", context=parent, attributes=observe.span_attributes(agent_id, "agent", self.attributes)
        )
        self.context = trace.set_span_in_context(self.agent, parent)
        self.child_attributes = {
            **self.attributes,
            **observe.agent_link(self.agent),
        }
        self.marker("session.start")

    def marker(self, name: str) -> None:
        attributes = self._observe.span_attributes(self.attributes["agent_id"], None, {
            **self.attributes, "execution.success": self.status in {"completed", "paused"}, "execution.outcome": self.status,
        })
        self.tracer.start_span(name, context=self.context, attributes=attributes).end()

    def start(self, key: str, name: str, kind: str, attributes: dict[str, Any] | None = None,
              *, parent_key: str | None = None) -> None:
        with self._lock:
            if not self._closed and key not in self._operations:
                parent = self._operations.get(parent_key) if parent_key else None
                child_attributes = self.child_attributes
                if parent is not None:
                    parent_attributes = getattr(parent, "attributes", None) or {}
                    child_attributes = {
                        **self.child_attributes,
                        "agent_id": str(parent_attributes.get("agent_id", self.attributes["agent_id"])),
                        **self._observe.agent_link(parent),
                    }
                values = {**child_attributes, **(attributes or {})}
                if kind == "agent":
                    values["agent_id"] = name
                context = trace.set_span_in_context(parent, self.context) if parent is not None else self.context
                self._operations[key] = self.tracer.start_span(
                    f"{name}.{kind}", context=context, attributes=self._observe.span_attributes(name, kind, values),
                )

    def end(self, key: str, *, error: bool = False, attributes: dict[str, Any] | None = None) -> None:
        with self._lock:
            span = self._operations.pop(key, None)
        if span is not None:
            span.set_attributes({"execution.success": not error, **(attributes or {})})
            if error:
                span.set_status(trace.StatusCode.ERROR)
            span.end()

    def event(self, event_type: str, data: dict[str, Any]) -> None:
        """Capture canonical tool metadata without inputs, results or error text."""
        try:
            key = str(data.get("tool_call_id", ""))
            if key and event_type == "tool.started":
                self.start(key, str(data.get("tool_name", "tool")), "tool")
            elif key and event_type in {"tool.completed", "tool.failed"}:
                self.end(key, error=event_type == "tool.failed" or bool(data.get("error")))
        except Exception:
            logger.warning("Scope tool instrumentation failed", exc_info=False)

    def finish(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
            keys = list(self._operations)
        for key in keys:
            self.end(key, error=True)
        self.agent.set_attributes({"execution.success": self.status in {"completed", "paused"}, "execution.outcome": self.status})
        if self.status in {"failed", "cancelled", "unconfirmed"}:
            self.agent.set_status(trace.StatusCode.ERROR)
        self.agent.end()
        # A pause ends this invocation segment; a resume gets a new session.
        # Unknown remote execution must not be reported as completed.
        if self.status != "unconfirmed":
            self.marker("session.end")


def current_scope_run() -> ScopeRun | None:
    return _current.get()


@contextmanager
def scope_session(agent_id: str, conversation_id: str, run_id: str | None = None,
                  traceparent: str | None = None, *, canonical_tools: bool = False) -> Iterator[ScopeRun | None]:
    existing = _current.get()
    provider = None if existing else _provider()
    if existing is not None or provider is None:
        yield existing
        return
    try:
        run = ScopeRun(provider, agent_id, conversation_id, run_id or uuid4().hex, traceparent, canonical_tools)
    except Exception:
        logger.warning("Scope session initialization failed", exc_info=False)
        yield None
        return
    token = _current.set(run)
    try:
        yield run
    except (asyncio.CancelledError, GeneratorExit):
        if run.status != "unconfirmed":
            run.status = "cancelled"
        raise
    except BaseException:
        if run.status != "unconfirmed":
            run.status = "failed"
        raise
    finally:
        _current.reset(token)
        try:
            run.finish()
        except Exception:
            logger.warning("Scope session finalization failed", exc_info=False)
