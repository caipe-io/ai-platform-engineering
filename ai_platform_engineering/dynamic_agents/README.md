# Dynamic Agents

Dynamic Agents (also known as Custom Agents) is the FastAPI runtime service that enables users to create, configure, and run AI agents dynamically. Agents are configurable through the UI and can be equipped with specific MCP tools, custom system prompts, and other Dynamic Agents as subagents.

## Overview

Dynamic Agents provide a flexible way to create purpose-built AI assistants without code changes:

- **Admin-configurable**: Create and manage agents through the UI (admin role required)
- **MCP Tool Integration**: Connect agents to any MCP-compatible tool server
- **Subagent Delegation**: Agents can delegate tasks to other Dynamic Agents
- **Multi-LLM Support**: Choose from multiple LLM providers (Anthropic, OpenAI, Azure, Bedrock, etc.)
- **Visibility Controls**: Private, team, or global agent visibility
- **Built-in Tools**: Optional fetch_url tool with domain ACLs

## Features

### MCP Server Integration
- Support for **stdio**, **SSE**, and **HTTP** transport types
- Per-agent tool selection (choose specific tools or all tools from a server)
- Live tool probing to discover available tools from MCP servers
- Namespaced tool names to avoid conflicts across servers

### Subagent System
- Configure other Dynamic Agents as subagents for task delegation
- Automatic `task` tool injection for subagent invocation
- Circular reference detection to prevent infinite loops
- Visibility-based access control (global agents can only use global subagents)

### Built-in Tools
- **fetch_url**: Fetch web content with domain-based access control
  - Configurable allowed domains (wildcards supported)
  - Automatic HTML-to-text conversion
  - JSON passthrough for API responses

### Visibility Model
| Visibility | Who can see/use | Who can modify |
|------------|-----------------|----------------|
| `private`  | Owner only      | Owner, Admin   |
| `team`     | Team members    | Owner, Admin   |
| `global`   | All users       | Admin only     |

### Tracing & Observability
- Langfuse integration for LLM tracing
- Per-session trace grouping
- Prometheus metrics at `/metrics` for requests, turns, model calls, tools, and runtime saturation
- Model usage by configured model ID, including provider-reported input and output tokens
- Exactly one terminal outcome per turn: `success`, `error`, `interrupted`, or `cancelled`
- Time to first user-visible response and end-to-end turn latency histograms

### Optional cognition protocols

For agents opted in through `COGNITION_PROTOCOL_RUNNER_AGENT_IDS`, provide
`--required-knowledge` and `--objective-clauses` as nonempty JSON arrays of
strings on the first ACCORD `handle` call. Keep the text stable so specialists
can reference it in their holdings and acceptance checks. Later calls reuse the
saved criteria. Manual `verify` calls provide both arrays explicitly.

### Optional structured responses

- Enable the `structured_response` middleware on the agent. It is disabled by
  default and exposes one option: `allowed_schema_ids`, a comma-separated
  allowlist. An empty allowlist accepts any schema ID.
- Chat `config_override` cannot add, remove, or change this middleware or its
  schema allowlist. Other middleware overrides remain available.
- A caller may send `client_context.response_format` with `type: json_schema`,
  an optional `schema_id`, and an object-root `schema`. The root agent receives
  a `submit_structured_response` tool and instructions to use it. Subagents do
  not receive this tool.
- Schemas use their declared supported JSON Schema dialect, or Draft 2020-12
  when omitted. Nullable types, nested objects/arrays, constraints, and local
  references within the schema are validated. Root references and external
  references are rejected; reference resolution never fetches URLs. Invalid active requests return an invocation
  error; disabled agents retain their existing behavior.
- Rejected submissions return validation feedback without publishing output.
  The agent may correct and resubmit. A model that cannot obtain required data
  can explain the limitation; a valid structured submission is not guaranteed.
- Each accepted submission is carried by its graph invocation and captured by
  its request's encoder. Custom SSE emits `structured_output` with
  `{payload, schema_id}`. AG-UI emits `CUSTOM` / `STRUCTURED_OUTPUT` with the same
  value. Events are delivered before any later approval interrupt; resume uses
  a fresh encoder and never reuses another request's result.
- Send the original `client_context.response_format` again on resume, including
  after runtime eviction. A changed response format on a later turn rebuilds
  the cached graph; a conflicting request during an active stream must retry.
- `/chat/invoke` includes `structured_output` and `structured_output_schema_id`
  only after an accepted submission. Otherwise its legacy response fields are
  unchanged. An accepted empty object is still returned.

### Optional app-context prompt adapter

- Structured `client_context` remains separate from the user's message.
- Off by default. Operators may opt in an agent through its deployment-owned YAML definition:

```yaml
app_context_prompt:
  app_ids: [example-app]
  fields: [title, selection.city, selection.forecast.temperature]
  max_bytes: 4096
```

- A chat `config_override` cannot enable or change this policy; the ordinary agent editor does not edit it.
- Send `source: agentic_app_context`, `trust: untrusted_user_visible_data`, the matching `appId`,
  and a timezone-qualified `expiresAt` in the next ten minutes. `selection` may be an object or JSON string.
- Only configured scalar paths are projected: `title`, `summary`, `route`, or dotted `selection.*` paths.
  Whole objects/arrays, credential-named paths, bearer/JWT-looking values and strings over 2,048 characters are omitted.
- Invalid/expired context, input over 16 KiB, or formatted output over the configured limit is omitted.
  Limits include the complete formatted reference block; oversize data is not silently truncated into invalid JSON.
  Expiration is rechecked when preparing model requests, including after a long-running tool.
- When PII middleware is enabled, the adapter omits the projection. PII middleware checks graph-state
  messages before this request-only block is added, so it cannot redact or block the projected data.
- The root agent receives a labelled, untrusted reference block in a copy of its current model request.
  The UI question, system instructions, attachments, and checkpoint messages are not rewritten.
  Subagents are not implicitly opted in. Context is task-local and reset on success, exception or cancellation.
- Streaming, invoke and resume use only the current request, including when the runtime is cached. Resume requires
  resending fresh context; no old snapshot is replayed. This adapter does not add snapshots to checkpoint state.
- App IDs, resource references and trust labels from the browser are not authorization evidence. Existing API/tool
  permissions remain authoritative. Delimiters and heuristics are not a prompt-injection defense or a secret scanner.
- Selected data reaches the model and may appear in provider traces/logs. Include only necessary, approved data.
  Existing raw-context tooling/templates and their telemetry are unchanged; this adapter is not a general DLP layer.

## Running Locally

Persistent runtimes ignore empty pending-checkpoint write batches. Compiled local
subgraphs can emit these acknowledgements after a successful model response;
the pinned MongoDB saver would otherwise submit an invalid empty bulk write and
cause the task to retry. Nonempty writes, serialization, persistence, and database
errors retain their upstream behavior. In-memory runtimes are unchanged.

### Prerequisites

- Python 3.14
- [uv](https://docs.astral.sh/uv/) (recommended) or pip
- MongoDB (local or remote)
- At least one LLM provider configured

### Installation

```bash
cd ai_platform_engineering/dynamic_agents

# Create virtual environment and install dependencies
uv sync

# Or with pip
pip install -e .
```

### Configuration

Create a `.env` file in the `dynamic_agents` directory:

```bash
# Server
HOST=0.0.0.0
PORT=8001
DEBUG=false
# Serve /metrics on a dedicated port instead of PORT (default: unset, same port as PORT).
# Useful when the main API port is on strict mTLS but metrics scrapers need a permissive port.
# METRICS_PORT=9001

# MongoDB
MONGODB_URI=mongodb://localhost:27017
MONGODB_DATABASE=caipe

# Collections (defaults shown)
DYNAMIC_AGENTS_COLLECTION=dynamic_agents
MCP_SERVERS_COLLECTION=mcp_servers

# Authentication
# Use Keycloak for local development and production.
KEYCLOAK_URL=http://localhost:7080
KEYCLOAK_REALM=caipe
# Set OIDC_ISSUER when the browser-facing issuer differs from KEYCLOAK_URL.
DEBUG=false

# LLM Provider (configure at least one)
# For Anthropic:
ANTHROPIC_API_KEY=your-api-key

# For OpenAI:
# OPENAI_API_KEY=your-api-key

# For Azure OpenAI:
# AZURE_OPENAI_ENDPOINT=https://your-resource.openai.azure.com
# AZURE_OPENAI_API_KEY=your-api-key
# AZURE_OPENAI_API_VERSION=2024-02-15-preview

# For AWS Bedrock:
# AWS_DEFAULT_REGION=us-west-2
# AWS_ACCESS_KEY_ID=your-key
# AWS_SECRET_ACCESS_KEY=your-secret

# Tracing (optional)
ENABLE_TRACING=false
# LANGFUSE_PUBLIC_KEY=pk-lf-xxx
# LANGFUSE_SECRET_KEY=sk-lf-xxx
# LANGFUSE_HOST=http://langfuse-web:3000

# Runtime
AGENT_RUNTIME_TTL_SECONDS=3600  # Cache TTL for agent runtimes

# CORS
CORS_ORIGINS=["*"]
```

### Running the Server

```bash
# With uv
uv run uvicorn dynamic_agents.main:app --reload --port 8001

# Or directly
python -m uvicorn dynamic_agents.main:app --reload --port 8001
```

The API documentation is available at:
- Swagger UI: http://localhost:8001/docs
- ReDoc: http://localhost:8001/redoc

## Tool call recovery

Every agent and subagent checks model output before executing tools:

- Output-limit stops (`length` / `max_tokens`), invalid tool-call JSON, and invalid
  Pydantic tool arguments trigger recovery. Remote JSON-schema tools are checked
  for missing required top-level arguments and malformed `required` metadata.
- The entire defective parallel batch is rejected, including otherwise complete
  calls. Rejected calls never run and raw tool-use blocks are removed from history.
- The model gets one repair attempt, with feedback to use smaller file edits.
  Consecutive failure counts belong to each invocation and reset after success.
- Exhaustion emits an actionable stream error for start/resume, or HTTP 422 for
  invoke. A later conversation turn can continue from the sanitized checkpoint.

This guard does not change context compaction thresholds or model output budgets.

## Configuration Reference

### Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `HOST` | Server bind address | `0.0.0.0` |
| `PORT` | Server port | `8001` |
| `METRICS_PORT` | Dedicated port for `/metrics` (0 = same as `PORT`) | `0` |
| `DEBUG` | Enable debug mode / hot reload | `false` |
| `LLM_STREAMING` | Set `false` to disable streaming requests to the model provider; browser chat events still use SSE | `true` |
| `MONGODB_URI` | MongoDB connection string | `mongodb://localhost:27017` |
| `MONGODB_DATABASE` | Database name | `caipe` |
| `DYNAMIC_AGENTS_COLLECTION` | Agents collection name | `dynamic_agents` |
| `MCP_SERVERS_COLLECTION` | MCP servers collection name | `mcp_servers` |
| `AUTONOMOUS_TASKS_COLLECTION` | Shared Autonomous task collection, used to authorize manual follow-up chats | `autonomous_tasks` |
| `AUTONOMOUS_RUNS_COLLECTION` | Shared Autonomous run collection, used to select the completed run context | `autonomous_runs` |
| `AGENT_RUNTIME_TTL_SECONDS` | Cache TTL for agent runtimes | `3600` |
| `CORS_ORIGINS` | Allowed CORS origins | `["*"]` |

### Models Configuration

#### Change streaming from the UI

Open **Agents → Agents**, edit an agent, and find **Model response streaming**
on **Basic Info**:

- **Use deployment default**: inherit `LLM_STREAMING` (enabled when unset).
- **Enabled**: request streaming responses from the model provider.
- **Disabled**: request complete responses, for proxies without streaming support.

Save the agent. Its next chat turn uses the new setting without a pod restart;
an already running turn keeps its existing model. This setting is stored as
`model.streaming` (`true`, `false`, or `null` for inheritance) and takes precedence
over the deployment default. Existing agent editing permissions still apply.
Subagents use their own saved model settings. The browser continues to receive
agent progress events over SSE in every mode.

#### Available models

Available LLM models are configured in `src/dynamic_agents/services/config.yaml`:

```yaml
models:
  - model: claude-sonnet-4-20250514
    name: Claude Sonnet 4
    provider: anthropic-claude
    description: Latest Claude Sonnet model

  - model: gpt-4o
    name: GPT-4o
    provider: openai
    description: OpenAI's latest model

  - model: gpt-4o
    name: GPT-4o (Azure)
    provider: azure-openai
    description: GPT-4o via Azure OpenAI
```

### Reasoning effort

Each agent stores a portable default of `low`, `medium`, `high`, or `max`.
Chats can override that value without changing the agent. The runtime only
sends the translated provider parameter for model families that advertise
support; other models retain their provider default.

For a private deployment alias, configure both sides of discovery:

- `MODEL_CAPABILITIES_JSON` advertises the alias and its supported
  `reasoning_efforts` to the Dynamic Agents API and UI.
- `LLM_REASONING_EFFORT_MAP_JSON` maps each portable level to the provider's
  native string or thinking-token budget.

## API Reference

### Health Endpoints

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/healthz` | GET | Health check with config info |
| `/readyz` | GET | Readiness check (MongoDB connectivity) |

### Agent Endpoints

| Endpoint | Method | Auth | Description |
|----------|--------|------|-------------|
| `/api/v1/agents` | GET | User | List agents visible to current user |
| `/api/v1/agents` | POST | Admin | Create new agent |
| `/api/v1/agents/{id}` | GET | User | Get agent by ID |
| `/api/v1/agents/{id}` | PATCH | Admin | Update agent |
| `/api/v1/agents/{id}` | DELETE | Admin | Delete agent |
| `/api/v1/agents/{id}/available-subagents` | GET | Admin | List available subagents |
| `/api/v1/agents/models` | GET | User | List available LLM models |
| `/api/v1/model-capabilities` | POST | User | Resolve input and reasoning capabilities for a model |

### MCP Server Endpoints

| Endpoint | Method | Auth | Description |
|----------|--------|------|-------------|
| `/api/v1/mcp-servers` | GET | Admin | List all MCP servers |
| `/api/v1/mcp-servers` | POST | Admin | Create new MCP server |
| `/api/v1/mcp-servers/{id}` | GET | Admin | Get server by ID |
| `/api/v1/mcp-servers/{id}` | PATCH | Admin | Update server |
| `/api/v1/mcp-servers/{id}` | DELETE | Admin | Delete server |
| `/api/v1/mcp-servers/{id}/probe` | POST | Admin | Probe server for available tools |

### Chat Endpoints

| Endpoint | Method | Auth | Description |
|----------|--------|------|-------------|
| `/api/v1/chat/stream` | POST | User | Stream chat response (SSE) |
| `/api/v1/chat/invoke` | POST | User | Non-streaming chat (simple integrations) |
| `/api/v1/chat/restart-runtime` | POST | User | Restart agent runtime (reconnect MCP servers) |

### Autonomous Manual Follow-ups

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/v1/autonomous/tasks/{task_id}/follow-up-chats` | GET | List the caller's existing manual follow-up links |
| `/api/v1/autonomous/tasks/{task_id}/runs/{run_id}/follow-up-chat` | POST | Create or reopen a private chat from the selected run's completed checkpoint |

- Requires Autonomous eligibility and task ownership (or admin); creation also requires agent-use permission.
- Follow-up identity comes from the validated user bearer, never `X-User-Context`. Tokens without email use the persisted subject-to-email directory; unresolved identities are denied. Admin access is checked through CAS's organization `manage` policy. Missing/invalid bearers and service-account tokens cannot create personal follow-ups.
- Reconstructs the completed run's checkpoint deltas (messages and in-checkpoint files) into a standalone snapshot, and copies available stored files into the independent context. No model execution occurs until the user sends a message in the new chat.
- Repeated clicks reuse the caller's chat while its saved context exists; they never overwrite it. After permanent deletion or context expiry, continuing creates a fresh copy from the original run, or returns `409` if that source has expired. Archived chats must be restored, not re-created.
- Requires the UI, Dynamic Agents, and Autonomous Agents to use the same MongoDB database for chat, task, and run records. Deploy both the UI and Dynamic Agents changes together.
- Missing snapshots, unfinished tool calls, and custom shared filesystem namespaces return `409`; they never fall back to an empty or shared context.
- Copy destinations are journaled before any private data is written. Failed attempts delete only their own checkpoints, writes, messages, and GridFS uploads (including incomplete chunks). Expired leases cannot publish or overwrite a successful chat.
- A background sweep runs at startup and every minute. It revokes expired five-minute copy leases, retries cleanup after outages, and finishes publication of completed copies. Recovery records remain when a writer was interrupted or a database write's outcome is unknown, so late writes can be cleaned again; these records contain copy coordinates, not chat content. Existing ready follow-ups remain reusable. Recovery covers new journaled attempts; old untracked copies are not bulk-deleted.
- Malformed recovery records are logged and deferred without blocking other attempts. Unexpected sweep errors are retried; cancellation still stops the worker, and shutdown closes the cache/database even if the worker failed.

Run the real-MongoDB copy/recovery tests against a disposable local MongoDB:

```bash
DEBUG=false FOLLOW_UP_TEST_MONGODB_URI=mongodb://127.0.0.1:27017 \
  uv run --frozen --group dev pytest tests/test_autonomous_follow_up_mongodb.py
```

These tests create and remove their own randomly named databases.

### Request/Response Examples

#### Create Agent

```bash
POST /api/v1/agents
Content-Type: application/json
Authorization: Bearer <token>

{
  "name": "Code Reviewer",
  "description": "Reviews code for bugs and best practices",
  "system_prompt": "You are an expert code reviewer...",
  "model_id": "claude-sonnet-4-20250514",
  "model_provider": "anthropic-claude",
  "visibility": "global",
  "allowed_tools": {
    "github": ["get_file_contents", "search_code"]
  },
  "builtin_tools": {
    "fetch_url": {
      "enabled": true,
      "allowed_domains": "*.github.com,docs.python.org"
    }
  },
  "subagents": [
    {
      "agent_id": "dynamic-agent-123",
      "name": "test-runner",
      "description": "Runs tests and reports results"
    }
  ]
}
```

#### Chat Stream

```bash
POST /api/v1/chat/stream
Content-Type: application/json
Authorization: Bearer <token>

{
  "message": "Review this code for security issues",
  "conversation_id": "conv-uuid-123",
  "agent_id": "dynamic-agent-456"
}
```

Response (SSE):
```
event: content
data: Let me review

event: content
data:  the code...

event: tool_start
data: {"tool_name":"github_get_file_contents","tool_call_id":"tc-1","args":{"path":"src/auth.py"},"agent":"Code Reviewer","is_builtin":false}

event: tool_end
data: {"tool_name":"github_get_file_contents","tool_call_id":"tc-1","agent":"Code Reviewer","is_builtin":false}

event: content
data: I found several issues...

event: done
data: {}
```

## SSE Event Types

For detailed documentation of all SSE event types including JSON structures, field descriptions, and implementation details, see **[SSE_EVENTS.md](./SSE_EVENTS.md)**.

Quick reference:
- `content` - LLM token streaming
- `tool_start` / `tool_end` - Tool invocation lifecycle
- `todo_update` - Task list updates
- `subagent_start` / `subagent_end` - Subagent delegation lifecycle
- `warning` / `error` - Warnings and errors (rendered inline in chat)
- `done` - Stream complete

## Testing

```bash
cd ai_platform_engineering/dynamic_agents

# Run tests
uv run pytest

# With coverage
uv run pytest --cov=dynamic_agents --cov-report=html
```

## Docker

When using the local Compose Keycloak service, join its network so the
`keycloak` hostname resolves. The issuer must match the browser-facing URL
in the token.

```bash
# Build
docker build -t dynamic-agents .

# Run
COMPOSE_NETWORK=$(docker inspect keycloak --format '{{range $name, $_ := .NetworkSettings.Networks}}{{println $name}}{{end}}')
docker run --network "$COMPOSE_NETWORK" -p 8001:8001 \
  -e MONGODB_URI=mongodb://host.docker.internal:27017 \
  -e KEYCLOAK_URL=http://keycloak:7080 \
  -e OIDC_ISSUER=http://localhost:7080/realms/caipe \
  -e ANTHROPIC_API_KEY=your-key \
  dynamic-agents
```

## Project Structure

```
dynamic_agents/
├── src/dynamic_agents/
│   ├── main.py              # FastAPI application entry point
│   ├── config.py            # Settings and configuration
│   ├── models.py            # Pydantic models
│   ├── logging.py           # Logging setup and request context
│   ├── auth/
│   │   ├── auth.py          # JWT authentication (authn)
│   │   └── access.py        # Access control checks (authz)
│   ├── routes/
│   │   ├── agents.py        # Agent CRUD endpoints
│   │   ├── mcp_servers.py   # MCP server endpoints
│   │   ├── chat.py          # Chat streaming endpoints
│   │   └── health.py        # Health check endpoints
│   └── services/
│       ├── agent_runtime.py # Agent execution and caching
│       ├── mongo.py         # MongoDB operations
│       ├── mcp_client.py    # MCP server connections
│       ├── builtin_tools.py # Built-in tool implementations
│       ├── stream_events.py # SSE event builders
│       ├── stream_trackers.py # SSE event emitters
│       └── models_config.py # LLM models configuration
├── tests/                   # Test files
├── pyproject.toml           # Project dependencies
└── README.md                # This file
```

## Related Documentation

- [ARCHITECTURE.md](./ARCHITECTURE.md) - Detailed architecture documentation
- [SSE_EVENTS.md](./SSE_EVENTS.md) - SSE event types and streaming protocol
- [UI Integration](../../ui/src/components/dynamic-agents/) - Frontend components
- [MCP Protocol](https://modelcontextprotocol.io/) - Model Context Protocol specification


## Remote A2A agents

### Remote Agents registry and discovery

Agent Builder uses **Advanced → Subagents → Add subagent** to select registered agents and override their timeout. Discovery, registration, credentials, and shared connection edits stay in **Agents → Remote Agents**. Open that tab from the builder without losing its draft, then use **Refresh agents** to see newly registered entries. Removing a selection only removes the parent reference.

- Open **Agents > Remote Agents** to register, edit and remove A2A endpoints.
  Agent builders use the same registry under **Advanced > Subagents > Add subagent**.
- Enter an agent base URL or a JSON Agent Card URL. **Discover Agent Card**
  previews the full card and fills the name, description and protocol metadata.
- **Public URLs** discovers up to eight supplied URLs per request. It sends no
  caller JWT or saved credentials. Review a result before registering it; nothing
  is automatically added. For protected cards, configure authentication before
  reading the card in the registration form.
- Choose **No authentication (public agent)** for anonymous A2A calls. Existing
  entries continue to use their configured authentication, defaulting to user JWT.
- Discovery and registry writes require organization management permission;
  other authenticated authors can view registered metadata.

Kubernetes discovery is off by default. In the Dynamic Agents subchart, enable
`a2aDiscovery.enabled` and configure `a2aDiscovery.namespaces` (empty uses the
release namespace). The chart projects a short-lived Kubernetes API token and
creates namespace Roles granting only `list` on Services and EndpointSlices.
For custom deployments, set `REMOTE_A2A_DISCOVERY_NAMESPACES` to a JSON array,
mount the standard service-account token and CA, and supply equivalent read-only
RBAC. The setting belongs on the service receiving the discovery API calls.

Services opt in with label `caipe.io/a2a-discovery: "true"` and a TCP port named
`a2a-https` or `a2a`. Optional annotation `caipe.io/a2a-path` supplies the base
path or JSON card path. Discovery shows ready endpoints and excludes ExternalName
Services. It uses Service DNS names rather than scanning Pod IPs. HTTP services
still require their exact origin in `REMOTE_A2A_ALLOWED_HTTP_ORIGINS`; discovery
does not relax credential destination policy. No Secret or Pod permissions are
needed. See the [A2A Agent Card specification](https://a2a-protocol.org/latest/specification/agent-card/).

- Register endpoints in **Agents > Remote Agents** as a platform admin.
- Select multiple registry entries for an agent or its subagents. Each entry becomes a callable tool.
- Configure an overall execution deadline (1–600 seconds); agent authors can override it per selection.
  The deadline includes credential resolution, Agent Card discovery, and execution; stream activity does not reset it.
- Check **Stream responses** when adding or editing a registry entry to opt into A2A streaming. It defaults to off and applies to callers of that entry.
- Streaming uses the official SDK and Agent Card capability negotiation. Endpoints without streaming support return complete responses.
- Remote text appears progressively in the running tool output panel, including calls from subagents. Artifact append/replacement semantics are preserved; the completed result is passed to the parent agent. Disconnected/failed streams surface errors rather than successful partial answers.
- Choose **User JWT**, **Saved secret**, or **Connected credential**, then set the header name.
- `Authorization` sends a Bearer token; other headers receive the value directly.
- Saved secrets require the invoking caller's use permission. Connected credentials resolve the invoking caller's own provider account.
- Set `CREDENTIAL_API_URL` to the UI credential API (for example `http://caipe-ui:3000/api/credentials`) for secrets and connected accounts. `CREDENTIAL_SERVICE_AUDIENCE` defaults to `caipe-credential-service`.
- Credentials resolve on every invocation. Registry edits invalidate cached runtimes on the next request.
- Agent Card discovery and calls use the official A2A SDK with JSON-RPC or HTTP+JSON negotiation.
- Calls use the registered endpoint. Register a gateway URL to gate A2A calls; `AGENT_GATEWAY_URL` configures MCP routing only.

### Native remote subagents (opt-in)

The runtime pins Deep Agents **0.7.37**. Dynamic Agents and the Deep Agents
Harness Engine image resolve the same version through their lockfiles.

- Set `features.remote_agents_as_subagents: true` on an agent configuration to register its selected A2A entries as LangChain `CompiledSubAgent` runnables. Set it separately on a configured local subagent to enable that subagent's remote delegation.
- Existing configurations keep the named-tool path. The flag defaults to false and is omitted from legacy serialized settings; no migration or package upgrade is required.
- The supervisor uses upstream `task(description, subagent_type="remote_<registry-id>")`. LangChain owns dispatch, isolated message state, tracing and result delivery; no extra model is created for the remote adapter.
- Both modes share the official A2A SDK transport, per-invocation caller credentials, deadline, origin checks, response/output limits and streaming negotiation. Partial output is attributed to the enclosing task, including nested delegation.
- To require human approval, configure `interrupt_on.builtin.task`. Enabling native mode with existing remote-tool approval rules fails validation: migrate those rules explicitly so the change cannot bypass an approval. Task-level approval also applies to local delegations.
- The middleware editor preserves the opt-in flag when editing other features. This initial rollout is configured through the agent API/configuration; it does not add an editor toggle.
- This phase supports synchronous, bounded text delegation. Parent tool middleware receives execution failures as an explicit error result rather than automatically resubmitting an uncertain remote command.
- Local cancellation unwinds the graph and closes the A2A client. It does **not** prove the remote task stopped. Persisted remote task/context IDs, acknowledged remote cancellation, input/auth-required continuation, durable child runs and ACP delegation remain separate milestones. Native mode reports input/auth-required tasks as unsupported continuations, never completed work.
- Harness Engine remains the execution authority. LangSmith Agent Server is not introduced. Remaining delivery stages are tracked in [#3381](https://github.com/caipe-io/ai-platform-engineering/issues/3381).

### Standalone examples

- [sample_a2a_agents](https://github.com/caipe-io/sample_a2a_agents) owns the Netutils and Weather example servers, their SDK adapter, tests, Docker image, and Compose/gateway configuration.
- Follow that repository's setup guide to attach the examples to the running platform network. They are not bundled in the Dynamic Agents image or platform Compose files.
- Register example agents for direct A2A calls or through a Keycloak JWT gateway in **Agents > Remote Agents**. Optionally enable **Stream responses** on each entry, then select them in **Advanced > Subagents > Add subagent** and **Save Changes**.

### Authentication and destination policy

- Registry writes and Agent Card discovery require CAS `manage` permission on the configured organization.
  The backend probe repeats this check using the validated caller JWT; context flags do not grant access.
- Parent agent execution requires CAS `use` permission. Selected remote entries define its callable tools.
  The remote agent or its gateway enforces its own policies with the configured credential.
- `DEBUG` controls diagnostics/reload and never creates an administrator identity.
  Use the [Keycloak developer workflow](../../deploy/keycloak/README.md#developer-authentication)
  for local login; its Compose override disables anonymous authentication and RBAC bypass flags.
- A2A credentials are sent only to the registered origin. Agent Cards that advertise
  another origin are rejected; register the externally reachable gateway origin instead.
- HTTPS is required by default. For private/local Docker examples, set
  `REMOTE_A2A_ALLOWED_HTTP_ORIGINS=["http://netutils-agent:8120","http://weather-agentgateway:4000"]`
  in the DA deployment. Trusting HTTP permits plaintext credential transmission on
  that network; do not add public HTTP origins.

### A2A execution and response limits

- `REMOTE_A2A_MAX_OUTPUT_BYTES`: maximum accumulated UTF-8 text (messages, artifacts, and status), default **1 MiB**.
- `REMOTE_A2A_MAX_RESPONSE_BYTES`: total HTTP response bytes across discovery and execution in one call, default **8 MiB**. All response bytes count, including metadata, non-text payloads and SSE comments, before SDK parsing.
- Configure these positive integer settings on the Dynamic Agents service. They apply to parent and subagent tools. UI timeouts remain bounded to 1–600 seconds.
- Discovery probes use the response cap and a **10-second overall deadline**.
- Requests use `Accept-Encoding: identity`; compressed responses are rejected to keep decompression from bypassing the response budget.
- Exceeding a limit fails the tool call and closes the active response stream and SDK client. Oversized snapshots are not emitted; partial output is not returned as a successful answer. Closing a local stream does not guarantee cancellation of work already running on the remote service.
- Remote endpoints must be trusted and administrator-approved. Mandatory AgentGateway routing, verified calling-agent identity and CAS delegation authorization are tracked in [#2914](https://github.com/caipe-io/ai-platform-engineering/issues/2914).

### Original GitHub skill packages

Agents can attach stable GitHub Hub IDs and optional `skill_pins` with the
SHA-256 of the original entry content and every ancillary file. The runtime
checks the complete scanned package before loading it; missing, changed or
unscanned packages fail closed. Chat overrides cannot clear pins or detach a
pinned skill. Authorized agent management can explicitly reselect a new version.
Original Hub command Markdown is materialized without adding frontmatter or
rewriting its instructions. Supporting references retain their relative paths.
Legacy unpinned Hub entries without frontmatter retain generated discovery
metadata; original imports and pinned Hub entries preserve their exact bytes.
Upstream tool declarations do not grant runtime tools or execution permission.

### Unified subagent selection

Agent Builder's Advanced step has one **Subagents** section. **Add subagent**
searches authorized CAIPE agents and the shared A2A registry, with runtime/source
labels. Published Harness children keep their runtime; enable Harness Engine
execution before using them. Discovery and credentials remain in Remote Agents,
which opens separately so an unsaved builder draft is retained.

Existing `subagents`, `allowed_remote_agents`, A2A timeout overrides and native
A2A opt-in settings are preserved. Removing a selection changes only the parent
reference. Catalog errors retain saved references and leave the other available
catalog usable. Sharing constraints and server-side authorization still apply.

### Optional Scope alongside Langfuse

`ENABLE_TRACING` controls Langfuse. Set `SCOPE_TRACING_ENABLED=true` and
`SCOPE_OTLP_ENDPOINT` to export Scope metadata. Both flags can be set together.

See [configuration, lifecycle and capture limits](../harness_engine/README.md#optional-scope-tracing).

#### Protocol skill evidence

Set `SCOPE_PROTOCOL_EVIDENCE_ENABLED=true` with Scope tracing to export the
available ACCORD/CONCORD initiator/receiver skill names and advertised `/skills/`
paths from system-message catalog entries. For matching `read_file` calls only,
export the advertised file path; for `activate_skill`/`run_skill_script`, export
only the matching protocol skill name. Descriptions, conversation text, script
arguments, file contents and tool results remain excluded. This defaults off.

Scope must support unprefixed `accord-*`/`concord-*` names and successful
Deep Agents `read_file` skill loads. Loading instructions establishes skill
activation; it does not prove the protocol scripts ran or an agreement completed.
Protocol metric evaluation still needs script execution evidence. The flag does
not enable cognitive-failure assessment of conversation content or grant execution
tools to agents. Assign and approve skills through the normal agent configuration.

#### Visible content for cognitive assessment

Set both `SCOPE_CONTENT_CAPTURE_ENABLED=true` and a comma-separated
`SCOPE_CONTENT_CAPTURE_AGENT_IDS` allowlist of exact root agent IDs. An empty
allowlist or `*` selects no agents. Selected sessions include visible model
messages, completions, tool calls/results and delegate instructions/results;
their child specialist spans inherit the session's selection. Other sessions
retain metadata-only capture. Langfuse configuration is independent.
The exporter writes both flattened prompt/completion fields for Scope's UI and
GenAI input/output message fields for its normalized cognitive trajectory.

Only enable this for conversations whose contents may be stored in the configured
Scope backend. This is content capture, not automatic secret redaction. Image,
file and reasoning blocks are excluded. Model capture is limited to 32 messages,
32,768 characters per message and 131,072 characters per prompt/completion; when
there are more than 32 messages, the first two and last 30 are selected. Tool and
delegate inputs/results are limited to 16,384 characters per direction. The
`scope.content.*_truncated` attributes mark missing evidence; do not interpret
an empty cognitive-failure report on incomplete evidence as validated correctness.

This supports LangChain/Deep Agents callbacks, including delegated specialists.
Canonical remote-harness tool events remain metadata-only. Capture exports actual
runtime data; it neither creates cognitive failures nor changes agent instructions.
