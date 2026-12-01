"""Create a private OTLP/HTTP trace pipeline for a configured backend."""

from opentelemetry.exporter.otlp.proto.http import Compression
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from requests import PreparedRequest, Request, Session


class _CollectorSession(Session):
    def prepare_request(self, request: Request) -> PreparedRequest:
        # The exporter merges process-wide OTLP headers into outgoing requests.
        request.headers = {
            "Content-Type": "application/x-protobuf",
            "User-Agent": "agent-telemetry",
        }
        return super().prepare_request(request)


def create_otlp_trace_provider(endpoint: str, service_name: str) -> TracerProvider:
    """Build an isolated, unauthenticated OTLP/HTTP connection to a collector."""
    session = _CollectorSession()
    session.trust_env = False
    exporter = OTLPSpanExporter(
        endpoint=f"{endpoint}/v1/traces",
        timeout=3,
        compression=Compression.NoCompression,
        session=session,
    )
    # The exporter configures this session from shared OTLP TLS settings.
    session.verify = True
    session.cert = None
    provider = TracerProvider(resource=Resource({"service.name": service_name}))
    provider.add_span_processor(BatchSpanProcessor(exporter))
    return provider
