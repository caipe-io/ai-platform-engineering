# Agent Context HMAC

CAIPE signs agent context on MCP tool calls routed through AgentGateway. The
OpenFGA Authz Bridge verifies that context before applying the tool policy for
the delegated agent. Caller authentication still uses the caller's JWT.

## How it works

```mermaid
sequenceDiagram
    participant Signer as Dynamic Agents or UI backend
    participant Gateway as AgentGateway
    participant Bridge as OpenFGA Authz Bridge
    participant FGA as OpenFGA
    participant MCP as MCP server

    Signer->>Gateway: Caller JWT and signed agent context
    Gateway->>Gateway: Validate caller JWT
    Gateway->>Bridge: Caller identity and MCP request
    Bridge->>FGA: Check caller and tool access
    FGA-->>Bridge: Authorization decisions
    Bridge-->>Gateway: Allow or deny
    Gateway->>MCP: Forward an authorized request
```

## What the secret does

| Header | Contents |
|---|---|
| `X-CAIPE-Agent-Context` | Base64url JSON containing the agent ID, issue time, and expiration. The UI backend also sets the context type. |
| `X-CAIPE-Agent-Context-Signature` | Hex-encoded HMAC-SHA256 over the encoded context. |

Delegated agent context expires after five minutes by default. The bridge
checks the signature, expiration, and the allowed lifetime for that context
type. Dynamic Agents signs fresh context for each MCP HTTP session.

## OpenFGA checks

1. The bridge checks the caller's gateway access. Restricted MCP servers also
   require the caller's server-level invoke grant.
2. For a delegated agent's `tools/call`, the caller needs `can_use` on the
   agent. The agent needs `can_call` on the exact tool or the server's
   wildcard tool.
3. Caller-keyed tool authorization also checks the caller's own grant. This
   requires both `CAIPE_AGENT_CONTEXT_HMAC_SECRET` and
   `CAIPE_CALLER_TOOL_CHECK_ENABLED=true` on the bridge. Knowledge Base search can
   use the caller's organization-level search permission.

Local contexts represent callers acting on their own behalf. The upstream Helm
chart defaults `callerToolCheck.enabled` to `false`. With that setting, local
calls can proceed without a per-caller tool grant if the caller passes the
gateway and any applicable server-level checks. Follow the
[caller-keyed authorization rollout](./rbac/workflows.md#rollout-safety-fr-012c--sc-011)
to enforce caller grants.

If the bridge has the secret configured, it rejects tool calls with missing,
invalid, or expired signed context. Without a secret on the bridge, the
signed-context checks do not run.

## Configuration

### Who must share the secret

| Component | Role |
|---|---|
| Dynamic Agents | Signs MCP tool calls made by an agent |
| CAIPE UI backend | Signs contexts for supported local and diagnostic tool calls |
| OpenFGA Authz Bridge | Verifies the signature and applies authorization checks |

Configure the same value as `CAIPE_AGENT_CONTEXT_HMAC_SECRET` in all three
components. Generate a value with `openssl rand -hex 32` and store it in your
deployment's credential store or local environment file.

### Docker Compose (local dev)

Set `CAIPE_AGENT_CONTEXT_HMAC_SECRET` in the root `.env` for a development stack
that routes MCP traffic through AgentGateway. Use the same value wherever the
UI backend, Dynamic Agents, and the bridge get their environment variables.
Dynamic Agents logs a startup warning if gateway routing is configured without
the secret.

### Kubernetes / Helm

Add `CAIPE_AGENT_CONTEXT_HMAC_SECRET` to the Secret used by all three workloads.
The UI loads it from `caipe-ui.existingSecret`. The other workloads select the
key through their `agentContext.existingSecret` values.

```yaml
caipe-ui:
  existingSecret: example-runtime-secret
dynamic-agents:
  agentContext:
    existingSecret:
      name: example-runtime-secret
      key: CAIPE_AGENT_CONTEXT_HMAC_SECRET
openfga-authz-bridge:
  agentContext:
    existingSecret:
      name: example-runtime-secret
      key: CAIPE_AGENT_CONTEXT_HMAC_SECRET
```

If the UI already uses an existing Secret for other settings, add the HMAC key
to that Secret. The KinD installer adds the HMAC key to `caipe-ui-secret` when
AgentGateway is enabled. On a fresh install with `--agentgateway --no-rbac-runtime`,
use `--ui-env-file=FILE` with UI secret settings such as `NEXTAUTH_SECRET` so the
installer can create that Secret before it patches it.

## Code references

- [Dynamic Agents signer](https://github.com/caipe-io/ai-platform-engineering/blob/main/ai_platform_engineering/dynamic_agents/src/dynamic_agents/services/mcp_client.py)
- [UI backend signer](https://github.com/caipe-io/ai-platform-engineering/blob/main/ui/src/lib/mcp-http-server-client.ts)
- [OpenFGA Authz Bridge](https://github.com/caipe-io/ai-platform-engineering/blob/main/deploy/openfga/bridge/main.py)
