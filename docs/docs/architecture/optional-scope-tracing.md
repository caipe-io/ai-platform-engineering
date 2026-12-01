---
title: Optional Scope tracing
description: Independent Scope and Langfuse export for agent execution.
---

## Configuration

| Backend | Enablement | Required configuration |
| --- | --- | --- |
| Langfuse | `ENABLE_TRACING=true` | `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY` |
| Scope | `SCOPE_TRACING_ENABLED=true` | `SCOPE_OTLP_ENDPOINT` |

Both flags default to off. Set either flag or both. Scope appends `/v1/traces`
to the collector's OTLP/HTTP base URL. `SCOPE_SERVICE_NAME` sets the Scope
application ID and defaults to `agent-runtime`.

Existing Langfuse deployments can keep their environment settings. When both
backends are enabled, Langfuse uses its existing callback and credentials, and
Scope sends its own spans to the configured collector.

With the umbrella Helm chart, set the Scope variables under
`harnessEngine.engine.env` for Harness Engine runs and under
`dynamic-agents.config` for standalone Dynamic Agents turns. Use a collector
endpoint reachable from the workload, for example
`http://scope-collector.observability.svc.cluster.local:4318`. Restart the
workload after changing the variables.

Scope connects directly to the collector and uses standard certificate
verification for HTTPS. Its requests and resource attributes are isolated
from shared OTLP header and resource settings.

## Exported metadata

The `agent-telemetry` package contains reusable OTLP/HTTP transport and a
Scope adapter. The adapter uses the Observe SDK's span schema and normalizer
to emit Scope attributes and standard OpenTelemetry GenAI fields. It loads the
SDK on the first enabled run and keeps its tracer provider private. Langfuse
and other application spans stay on their existing provider.

The Harness Engine owns the Scope session for detached runs and an in-process
Dynamic Agents runtime shares that session. Standalone turns own their own
sessions. Scope starts its own trace unless the caller provides a traceparent
for explicit correlation.

By default Scope exports agent and tool names, model names, token counts when available,
execution outcomes, and delegation relationships. Harness adapters contribute
the tool events they report. Prompts, responses, tool arguments, and tool
results are excluded. Collector failures are isolated from agent execution.

Dynamic Agents can enable protocol skill evidence and visible content capture
independently. Content capture requires an exact root-agent allowlist. Both
options default to off. [Dynamic Agents tracing configuration](https://github.com/caipe-io/ai-platform-engineering/tree/main/ai_platform_engineering/dynamic_agents#optional-scope-alongside-langfuse)
