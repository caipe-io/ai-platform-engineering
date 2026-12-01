import asyncio
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from unittest.mock import Mock

import pytest
from agent_telemetry import otlp as otlp_module
from agent_telemetry import scope as scope_module
from agent_telemetry.scope import current_scope_run, scope_session
from opentelemetry import trace
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter


@pytest.fixture
def capture(monkeypatch: pytest.MonkeyPatch) -> Iterator[InMemorySpanExporter]:
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    monkeypatch.setattr(scope_module, '_provider', lambda: provider)
    yield exporter
    provider.shutdown()


def test_disabled_does_not_construct_exporter(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv('SCOPE_TRACING_ENABLED', raising=False)
    exporter = Mock(side_effect=AssertionError('exporter must not be constructed'))
    monkeypatch.setattr(otlp_module, 'OTLPSpanExporter', exporter)
    scope_module._provider.cache_clear()
    try:
        with scope_session('primary', 'conversation-primary') as run:
            assert run is None
        exporter.assert_not_called()
    finally:
        scope_module._provider.cache_clear()


@pytest.mark.parametrize('endpoint', ['', 'ftp://example.test', 'https://user:secret@example.test', 'http://[invalid'])
def test_bad_configuration_disables_only_scope(monkeypatch: pytest.MonkeyPatch, endpoint: str) -> None:
    monkeypatch.setenv('SCOPE_TRACING_ENABLED', 'true')
    monkeypatch.setenv('SCOPE_OTLP_ENDPOINT', endpoint)
    scope_module._provider.cache_clear()
    try:
        with scope_session('primary', 'conversation-primary') as run:
            assert run is None
    finally:
        scope_module._provider.cache_clear()


def test_session_tool_linkage_nested_deduplication_and_payload_exclusion(capture: InMemorySpanExporter) -> None:
    global_provider = trace.get_tracer_provider()
    with scope_session('primary', 'conversation-primary', 'run-primary') as run:
        with scope_session('primary', 'conversation-primary') as nested:
            assert nested is run
            run.event('tool.started', {'tool_call_id': 'tool-primary', 'tool_name': 'lookup', 'args': 'private-input'})
            run.event('tool.started', {'tool_call_id': 'tool-primary', 'tool_name': 'lookup'})
            run.event('tool.completed', {'tool_call_id': 'tool-primary', 'result': 'private-result'})
    spans = capture.get_finished_spans()
    assert [s.name for s in spans] == ['session.start', 'lookup.tool', 'primary.agent', 'session.end']
    agent = next(s for s in spans if s.name == 'primary.agent')
    tool = next(s for s in spans if s.name == 'lookup.tool')
    assert tool.parent.span_id == agent.context.span_id
    assert tool.attributes['ioa_observe.agent.span_id'] == format(agent.context.span_id, '016x')
    assert tool.attributes['gen_ai.operation.name'] == 'execute_tool'
    assert tool.attributes['gen_ai.tool.name'] == 'lookup'
    assert agent.attributes['gen_ai.operation.name'] == 'invoke_agent'
    assert agent.attributes['gen_ai.agent.name'] == 'primary'
    assert {s.attributes['session.id'] for s in spans} == {'run-primary'}
    assert {s.attributes['gen_ai.conversation.id'] for s in spans} == {'run-primary'}
    assert not any('private-' in str(s.attributes) for s in spans)
    assert current_scope_run() is None
    assert trace.get_tracer_provider() is global_provider


@pytest.mark.parametrize('outcome,completion', [('paused', True), ('failed', True), ('unconfirmed', False)])
def test_outcomes_do_not_claim_unknown_remote_completion(capture: InMemorySpanExporter, outcome: str, completion: bool) -> None:
    with scope_session('primary', 'conversation-primary') as run:
        run.status = outcome
    spans = capture.get_finished_spans()
    assert ('session.end' in [s.name for s in spans]) is completion
    agent = next(s for s in spans if s.name == 'primary.agent')
    assert agent.attributes['execution.outcome'] == outcome
    assert agent.attributes['execution.success'] is (outcome == 'paused')


def test_cancellation_and_instrumentation_failure_preserve_original_exception(capture: InMemorySpanExporter, monkeypatch: pytest.MonkeyPatch) -> None:
    error = asyncio.CancelledError()
    with pytest.raises(asyncio.CancelledError) as raised:
        with scope_session('primary', 'conversation-primary'):
            raise error
    assert raised.value is error
    assert capture.get_finished_spans()[-1].attributes['execution.outcome'] == 'cancelled'
    monkeypatch.setattr(scope_module.ScopeRun, 'finish', Mock(side_effect=RuntimeError('collector unavailable')))
    original = ValueError('private-error')
    with pytest.raises(ValueError) as raised:
        with scope_session('primary', 'conversation-primary'):
            raise original
    assert raised.value is original


@pytest.mark.parametrize('error_type', [RuntimeError, asyncio.CancelledError])
def test_unconfirmed_outcome_survives_cleanup_failure(capture: InMemorySpanExporter, error_type: type[BaseException]) -> None:
    with pytest.raises(error_type):
        with scope_session('primary', 'conversation-primary') as run:
            run.status = 'unconfirmed'
            raise error_type()
    spans = capture.get_finished_spans()
    assert [s.name for s in spans] == ['session.start', 'primary.agent']
    assert spans[-1].attributes['execution.outcome'] == 'unconfirmed'


@pytest.mark.asyncio
async def test_concurrent_sessions_are_isolated(capture: InMemorySpanExporter) -> None:
    async def execute(name: str) -> None:
        with scope_session('primary', 'conversation-primary', name):
            await asyncio.sleep(0)
            assert current_scope_run().attributes['session.id'] == name
    await asyncio.gather(execute('run-primary'), execute('run-secondary'))
    agents = [s for s in capture.get_finished_spans() if s.name == 'primary.agent']
    assert len({s.context.trace_id for s in agents}) == 2


def test_incoming_trace_context_is_continued(capture: InMemorySpanExporter) -> None:
    with scope_session('primary', 'conversation-primary', traceparent='00-' + '1' * 32 + '-' + '2' * 16 + '-01'):
        pass
    agent = next(s for s in capture.get_finished_spans() if s.name == 'primary.agent')
    assert agent.context.trace_id == int('1' * 32, 16)
    assert agent.parent.span_id == int('2' * 16, 16)


def test_scope_uses_only_explicit_incoming_trace_context(capture: InMemorySpanExporter) -> None:
    other_provider = TracerProvider()
    try:
        with other_provider.get_tracer('other-backend').start_as_current_span('other-backend-span') as ambient:
            with scope_session('primary', 'conversation-primary'):
                assert trace.get_current_span() is ambient
        agent = next(s for s in capture.get_finished_spans() if s.name == 'primary.agent')
        assert agent.parent is None
        assert agent.context.trace_id != ambient.get_span_context().trace_id
    finally:
        other_provider.shutdown()


def test_scope_export_configuration_is_independent(monkeypatch: pytest.MonkeyPatch) -> None:
    received = []

    class Collector(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            received.append((self.path, self.headers, self.rfile.read(int(self.headers["Content-Length"]))))
            self.send_response(200)
            self.end_headers()

    monkeypatch.setenv('SCOPE_TRACING_ENABLED', 'true')
    monkeypatch.setenv('SCOPE_SERVICE_NAME', 'primary-runtime')
    monkeypatch.setenv('OTEL_EXPORTER_OTLP_ENDPOINT', 'https://other.example.test')
    monkeypatch.setenv('OTEL_EXPORTER_OTLP_HEADERS', 'Authorization=private-token,X-Api-Key=private-api-key')
    monkeypatch.setenv('OTEL_EXPORTER_OTLP_COMPRESSION', 'gzip')
    monkeypatch.setenv('OTEL_RESOURCE_ATTRIBUTES', 'service.namespace=other-backend')
    scope_module._provider.cache_clear()
    with ThreadingHTTPServer(('127.0.0.1', 0), Collector) as collector:
        thread = Thread(target=collector.serve_forever, daemon=True)
        thread.start()
        monkeypatch.setenv('SCOPE_OTLP_ENDPOINT', f'http://127.0.0.1:{collector.server_port}')
        try:
            with scope_session('primary', 'conversation-primary') as run:
                assert run is not None
            scope_module._provider().shutdown()
        finally:
            scope_module._provider.cache_clear()
            collector.shutdown()
            thread.join()

    [(path, headers, body)] = received
    assert path == '/v1/traces'
    assert 'Authorization' not in headers and 'X-Api-Key' not in headers
    assert headers['Content-Type'] == 'application/x-protobuf'
    request = ExportTraceServiceRequest.FromString(body)
    [resource] = request.resource_spans
    assert {attr.key: attr.value.string_value for attr in resource.resource.attributes} == {
        'service.name': 'primary-runtime',
    }
    assert {s.name for spans in resource.scope_spans for s in spans.spans} == {
        'session.start', 'primary.agent', 'session.end',
    }
