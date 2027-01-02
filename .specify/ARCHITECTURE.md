# Architecture for feature planning

Start with the [system diagram](../docs/docs/architecture/index.md) and the
[repository map](../AGENTS.md). Check the implementation and component
README for the specific path you intend to change.

| Concern | Where to start |
| --- | --- |
| Defining an agent | [Agent Builder](../docs/docs/features/agent-builder.md) stores instructions, model selection, tools, and skills. [Creating an agent](../docs/docs/development/creating-an-agent.md) covers UI and chart configuration. |
| Executing a run | [Runtime selection](../docs/docs/features/harness-runtimes.md) explains the boundary between Dynamic Agents and Harness Engine. Preserve session bindings across turns. |
| Streaming | [AG-UI events](../docs/docs/architecture/streaming_architecture.md) carry text, tool progress, interruptions, and completion over SSE. |
| Adding a tool | Reuse the [MCP server](../docs/docs/development/creating-mcp-server.md) for the integration. Bound result sizes and handle pagination and rate limits there. |
| Authorization | Use the existing [authorization boundaries](../docs/docs/security/rbac/architecture.md) and [gateway checks](../docs/docs/architecture/gateway.md) for tool access. |
| Model access | [Provider connections](../docs/docs/features/model-providers.md) describe configuration and credential access. Use the [shared model wrapper](../ai_platform_engineering/llm_wrapper/README.md) for provider calls. |

## Decisions and proposals

Keep new architectural decisions close to the relevant maintained guide.
Use [Spec Kit](./SPECS.md) for the feature's acceptance criteria, plan, and
contracts. Verify the implementation against the [quality gates](./TESTING.md).

The [gateway budgets and quotas proposal](../docs/docs/specs/2026-10-10-byo-llm-gateway-budgets-quotas/spec.md)
describes a draft design for external enforcement of limits. Check provider
configuration and runtime support before assuming those controls are available.
