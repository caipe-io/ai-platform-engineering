# Harness Engine

Execution control plane for opt-in Deep Agents, AgentCore and Claude Agent SDK
adapters. The default installation continues to use the existing Dynamic Agents
service until an operator enables the Engine integration.

See [runtime images and restricted workers](../../deploy/harness-engine/README.md)
for publishing, Compose controls and network requirements.

## Boundary

- Deep Agents reuses the Dynamic Agents graph, tool, middleware, skill, file and
  checkpoint implementation. Compatibility HTTP routes remain available.
- Complete agent blueprints and immutable versions are stored separately in
  `harness_agents` and `harness_agent_versions`.
- Durable `harness_sessions` bind an owner, agent version, and conversation to
  one native provider session. Existing conversations remain pinned when an
  agent is edited.
- `CAIPEAgentSessionManager` owns opaque binding IDs, ownership, version pinning,
  epochs, persistence, and clear. Each adapter supplies a narrow
  `ProviderSessionManager` for native open/observe/close behavior.
- Runs and replayable events are stored in `harness_runs` and `harness_events`.
- Event-head commits and pending-event materialization retry aborted database writes with code 112 using bounded backoff. This handles concurrent producer/replay writes on Mongo-compatible DocumentDB without rerunning the provider or duplicating events. Other database errors still fail immediately.
- The same caller/agent/conversation tuple receives the same opaque binding.
  AgentCore derives a stable `runtimeSessionId`; Claude persists the SDK result
  session ID and supplies it through `resume` on the next turn.
- The BFF authenticates and authorizes callers, then uses an internal service
  credential. Deep Agents additionally receives the current delegated bearer in
  transient execution context for CAS/MCP checks; it is excluded from persisted
  runs and events. Claude SDK tool brokers receive the delegated bearer only
  for caller-scoped BFF requests, including across a private worker connection.
- A provider invocation belongs to Harness Engine, not to an SSE subscriber. Closing a browser or BFF connection only removes that subscription.
- The chat UI subscribes through fetch-based SSE and reattaches with the admitted run ID and event cursor after a refresh or transport failure. It never reposts the prompt to recover a run.
- Open Engine chats also check for newly admitted shared turns every three seconds
  and on window focus. Observers load saved prompts and replay the admitted journal
  read-only; completed turns are reconciled without duplicate assistant messages.
- Only a server terminal event confirms completion. A closed connection or unfinished saved response must not mark pending tools or the turn as done.
- The existing BFF `/api/v1/chat/*` routes form Harness Gateway. They read the
  BFF-owned `execution_harness_id`, preserve Dynamic Agents for missing/default
  values, and translate Harness Engine canonical events for existing clients.
- The gateway pins each owner/agent/conversation backend in the BFF's
  `harness_gateway_bindings` collection. An agent edit does not change an
  existing conversation's runtime. Clear rotates the native epoch and retains
  routing ownership, including while the optional Engine is unavailable.
- On first use, the gateway adopts native checkpoints from the application's
  configured checkpoint collection and Engine sessions from the internal API.
  Conflicting contexts return `409`. Known native context remains usable when
  optional Engine lookup is unavailable. The BFF does not read Engine's private DB.
- Rollout availability tradeoff: once Engine is configured, an unbound chat
  without a native checkpoint requires a successful Engine lookup, even with
  `HARNESS_ENGINE_DEEP_AGENTS_ENABLED=false`. An outage returns `503`; restoring
  Engine and retrying preserves the same chat. Absence of a native checkpoint
  cannot prove that an older Engine session does not exist. Known native context
  and existing native routing pins remain usable.
  [Follow-up #3223](https://github.com/caipe-io/ai-platform-engineering/issues/3223)
  tracks authoritative first-use provenance before broad rollout.
- Missing Engine configuration returns `503` for saved SDK agents or pinned
  Engine conversations. Legacy/default agents still use Dynamic Agents.

## Agent Builder harness status

- LangChain Deep Agents is **Stable**, including its opt-in Engine integration.
- All other CAIPE runtime integrations are **Experimental**. Configured runtimes
  are selectable by default; experimental status does not require an opt-in.
  Missing configuration and explicit operator blocks still prevent execution.
- Agent Builder's **ⓘ** control compares the execution options. **Claude Agent
  SDK (Local)** calls the SDK inside the Engine service. **Remote worker** moves
  SDK execution to a worker; **SDK (ACP)** runs an ACP adapter process on that
  worker. ACP changes the execution boundary, not session ownership: Engine and
  Gateway retain run persistence, authorization, and replay.
- **Claude Agent SDK (ACP)** preserves the existing `claude_code_acp` harness.
  **Claude Code CLI (ACP)** is a separate `claude_code_cli_acp` harness that starts
  the pinned CLI executable directly. ACP session allocation is distinct from a
  native CLI conversation: an early stop or startup failure before persistence
  keeps the same allocated ID for the next first invocation. Native transcripts
  or observed inference/tool output pin subsequent turns to resume; legacy or
  already-started sessions never fall back to a fresh invocation. Unconfirmed
  process/tool drain still retains the outer Engine/worker reservation.
  Each has its own worker profile and saved
  workspace; existing conversations keep their original runtime.
- The optional `deploy/harness-engine/compose.claude-cli-acp.yaml` overlay adds the
  CLI worker. See [Claude ACP architecture](../../docs/docs/architecture/claude-acp.md)
  for connection settings, native tool policy and persistence boundaries.
- Read the [Claude ACP threat model](../../docs/docs/security/claude-acp-threat-model.md)
  before enabling native tools or sharing workers across trust domains. It covers
  capability lifetime, caller/provider credentials, cancellation and isolation limits.

## Connect an existing AgentCore deployment

- Agent Builder lists **Amazon Bedrock AgentCore (Remote sessions) — Experimental**.
  CAIPE keeps the native `runtimeSessionId` pinned to the conversation binding.
- In **Agent Builder → Execution harness**, a platform administrator chooses
  **Add existing AgentCore agent**, enters a connection ID beginning with `existing-`, a Harness or
  Runtime ARN, its matching AWS Region, and a qualifier.
- Registration saves an immutable `shared` operator profile in
  `harness_agentcore_profiles`. MongoDB preserves it across restarts; the
  development memory backend does not. Identical retries reuse the connection;
  an existing ID cannot be pointed at a different target.
- The current Builder selects AgentCore and the connection, preserving the
  draft's instructions, owner-team and sharing choices. Save the agent to apply it.
  The connection also remains available in the operator profile picker.
- Registration checks ARN syntax and Region consistency. The Engine uses its
  existing AWS credentials; IAM invocation permission is checked when chatting.
  Registering does not discover AWS resources or import configuration/history.
- Managed Harness calls use CAIPE instructions. Custom Runtimes must accept
  the adapter's request/response contract. Native provider tools keep their AWS
  permissions; CAIPE tool grants do not automatically constrain them.
- Registration requires both `admin_ui#admin` and CAS management permission on
  `system_config:platform` in the BFF. The internal endpoint additionally
  requires the service credential and an admin marker set only by that route.
  The normal catalog exposes profile aliases, never ARNs or credentials.
- Connections extend the operator allowlist for agent builders. Chat/run access
  still requires current CAIPE agent and conversation permissions. Each caller,
  agent and conversation keeps its own Engine binding/provider session.
- Shared connections never create, update or delete the AWS deployment. Removing
  a CAIPE agent removes its CAIPE records; the imported target remains external.

## App-owned chat streams

- The BFF's start, resume, cancel and status routes share one dispatcher after
  agent-use and conversation-write authorization.
- Installed apps use their server-declared assistant paths through the shared
  app proxy, preserving the resolved caller and canonical conversation ID.
  App errors, denials and unsupported operations return directly.
- Other start/resume/cancel requests resolve their runtime conversation ID and
  pinned Harness Gateway backend. Provider dispatch does not require the
  Dynamic Agents service configuration.
- App-owned assistants require streaming; non-streaming invoke returns `501`
  before creating a native/provider binding. Engine status is available for pinned Engine sessions; app status remains
  available only when the app declares it. Unsupported runtimes return `501`.
- Host chat panels, overlays and cross-window app status use the existing
  shared UI/store contracts. Provider runs retain Engine-owned detached
  execution and replay; app streams keep their app-owned session lifecycle.

## Authorization boundary

- The BFF checks current agent use and conversation write before execution,
  resume, Stop or clear. A saved agent participant must match the requested
  agent; an authorized request cannot substitute another agent's runtime.
- Direct Engine admission also verifies the pinned gateway target is a
  provider runtime, preserving native session ownership.
- Shared viewers can read Engine status and replay with current conversation
  read permission. The BFF derives the agent from the saved conversation and
  supplies a bounded internal read scope; the real viewer identity is retained.
  The Engine rejects that scope on mutation routes. Browser headers cannot
  grant this scope, and a run from another conversation cannot be substituted.
- Execution controls retain agent use, conversation write, and Engine owner
  checks. Keeping a run ID does not retain revoked access. Read-only viewers never
  write transcript messages; the run owner retains final-answer persistence.
- A conversation keeps its original agent. Recovery with another agent creates
  a separate empty chat; it preserves the original history, sharing, and binding.
  An agent hidden by permissions is shown as unavailable, never assumed deleted.
- Service accounts retain their principal classification in platform checks.
  Engine uses internal credentials plus the verified caller subject; app-owned
  streams use the exact authenticated interactive user.
- The Engine event subscription rechecks current caller, agent/conversation
  scope and read permission every 15 seconds, including while idle. Chunks
  arriving after a check is due wait for its result. Revocation or a failed
  authorization check closes only that subscriber; the producer continues.
  Downstream app/tool resource checks remain authoritative for their operations.

## Session flow

```mermaid
sequenceDiagram
    participant Browser
    participant BFF
    participant HE as Harness Engine
    participant MongoDB
    participant AC as AgentCore Runtime

    Browser->>BFF: POST /api/v1/chat/stream/start
    Note over BFF: Resolve pinned backend or adopt the saved session
    BFF->>HE: POST /api/v1/runs (internal token + subject)
    HE->>MongoDB: resolve binding + reserve queued run
    HE-->>BFF: 202 run_id
    HE->>AC: invoke/resume native session
    AC-->>HE: streaming chunks
    HE->>MongoDB: append sequenced events
    Browser->>BFF: GET events/stream?after=N
    BFF->>HE: subscribe after N
    HE-->>Browser: replay + live SSE
    Browser--xBFF: disconnect
    Note over HE,AC: invocation continues
    Browser->>BFF: reconnect with Last-Event-ID
    BFF->>HE: subscribe after last event
    HE-->>Browser: remaining replay + live SSE
```

Web UI, Slack, and Webex use the same gateway routes and AG-UI contract. They
do not load provider SDKs or implement harness-specific routing. Deep Agents supports start, pause/resume, attachments, native subagents, rewind,
files, cancellation, invoke and replay. Other adapters continue to reject
features they do not implement through their effective capability descriptors.

CAIPE CLI `0.2.24` also uses the AG-UI gateway contract. Harness Gateway emits
camel-case `toolCallId` fields expected by that release and carries its optional
per-turn `context` into the provider system prompt without modifying the saved
agent blueprint. The additive accessible-agents response includes `harness_id`
and `harness_name` for newer CLIs. Those clients retain `X-Harness-Run-ID` and
the SSE cursor so a dropped connection resumes the detached run through the
canonical replay endpoint without resubmitting the prompt.

The BFF remains horizontally stateless. Harness Engine is session-aware through
durable bindings and owns each provider task after returning `202`. `run_id`, an
event cursor, MongoDB, and the provider session ID form the reconnect contract.
This avoids sticky BFF sessions and keeps execution alive when a browser or BFF
subscriber disconnects. Process-failure takeover of an in-flight provider call
is not implemented yet; completed event replay and subsequent thread resume are.

## Admission and replay guarantees

- Each binding has one durable run reservation. Reserve before compiling the
  prompt; a distinct overlapping request returns `409`.
- Stop persists a cancellation request that the owning producer observes across
  replicas. A dispatched provider drains with further content suppressed before
  releasing its reservation. `cancelled: false, cancellation_requested: true`
  means stop is pending; a request handled by another replica cannot free the slot.
- `client_request_id` is scoped to owner, agent and conversation. Identical
  retries return the original run; reusing a key with different input returns
  `409`, including after completion.
- Clear closes the durable binding before provider cleanup. Dispatch uses a
  conditional write against the active reservation, so a start paused during
  compilation cannot invoke the provider after a successful clear.
- MongoDB publishes each event's payload, sequence and run status in one run
  document update. Appenders and readers idempotently copy the pending event
  into `harness_events`, recovering an interruption between the two writes.
- Missing or expired replay tails return `409` with `replay_unavailable` before
  subscription. A gap discovered on an open SSE stream emits `run.failed` with
  that code and closes the stream.
- Nonstreaming invoke consumes events through the committed terminal sequence
  before returning or persisting the response.
- A lost producer still requires an explicit clear; provider takeover after
  process failure remains outside this implementation.

## Portable contract

- `AgentBlueprint` owns portable prompt, model, tool, thread, memory, workspace,
  streaming, delegation, and run-limit policy.
- `HarnessDescriptor` advertises sanitized operator profiles, a bounded JSON
  Schema, and `native`/`emulated`/`unsupported`/`unavailable` capabilities.
- `HarnessRegistry` validates and normalizes a draft, returns a catalog revision
  and configuration fingerprint, then resolves the selected adapter at run time.
- Adapters receive `RunContext` and emit canonical events only.
- Adapters expose a provider-specific session manager; they do not persist or
  derive CAIPE binding ownership themselves.
- Broker protocols isolate thread state, memory, tools, sandboxes, prompts,
  delegation, and telemetry from SDK-specific code.

See [Portable abstractions](../../docs/docs/specs/2026-08-17-harness-engine/portable-abstractions.md)
for the full contract, UI flow, persistence model, and sandbox target architecture.

## Configuration

Harness Engine variables use the `HARNESS_ENGINE_` prefix:

- `HARNESS_ENGINE_INTERNAL_TOKEN`: required BFF-to-engine credential.
- `HARNESS_ENGINE_STORAGE_BACKEND`: `mongodb` for durable/replayable production sessions; `memory` for tests and local development.
- `HARNESS_ENGINE_MONGODB_URI` and `HARNESS_ENGINE_MONGODB_DATABASE`.
- `HARNESS_ENGINE_AGENTCORE_RUNTIMES_JSON`: sanitized AgentCore profile map.
  - Backward-compatible shared target: `{"primary":{"provisioning":"shared","arn":"arn:aws:bedrock-agentcore:us-east-1:111122223333:harness/example-AbCdEf1234","qualifier":"DEFAULT","region":"us-east-1"}}`.
  - One AWS Harness per CAIPE agent: `{"primary":{"provisioning":"per_agent","execution_role_arn":"arn:aws:iam::111122223333:role/example-agentcore-role","region":"us-east-1","model_id":"global.anthropic.claude-sonnet-example"}}`.
  In `per_agent` mode, Harness Engine creates and deletes the AWS Harness and
  stores its ARN and provider-configuration fingerprint in the private
  `harness_provider_resources` collection. Provider-relevant edits update the
  same AWS Harness in place. Agent blueprints and browser responses contain
  only the profile ID.
  Creation retries retain their idempotency token when the outcome is unknown.
  When AWS explicitly confirms that a token's resource was deleted, replicas
  derive the same replacement token. A bounded walk handles retained deletion
  tombstones without dispatching a new creation after an ambiguous failure.
  CAIPE-managed Harnesses explicitly disable provider built-in tools while
  portable AgentCore tool bindings remain unavailable. Shared, externally
  managed connections retain their operator-owned tool configuration.
- `HARNESS_ENGINE_AGENTCORE_PROVISION_TIMEOUT_SECONDS` and
  `HARNESS_ENGINE_AGENTCORE_PROVISION_POLL_SECONDS`: readiness polling bounds
  for per-agent Harness creation.

The workload policy for `per_agent` profiles must include the Harness actions
and their documented AgentCore dependencies: runtime/runtime-endpoint, memory,
and workload-identity create/update/delete permissions in the configured
account and Region. `iam:PassRole` must be restricted to the profile's execution
role and `bedrock-agentcore.amazonaws.com`.

Minimum lifecycle action groups:

- create: `CreateHarness`, `CreateHarnessEndpoint`, `CreateAgentRuntime`,
  `CreateAgentRuntimeEndpoint`, `CreateMemory`, `CreateWorkloadIdentity`, and
  `TagResource`;
- update: `UpdateHarness`, `UpdateHarnessEndpoint`, `UpdateAgentRuntime`,
  `UpdateAgentRuntimeEndpoint`, and `UpdateMemory`;
- inspect: `GetHarness`, `GetAgentRuntime`, `GetAgentRuntimeEndpoint`,
  `GetMemory`, and `GetWorkloadIdentity`;
- delete: `DeleteHarness`, `DeleteHarnessEndpoint`, `DeleteAgentRuntime`,
  `DeleteAgentRuntimeEndpoint`, `DeleteMemory`, and `DeleteWorkloadIdentity`.

Creation permissions use `Resource: *` with an `aws:RequestedRegion`
condition because the provider resources do not exist yet. Existing-resource
actions should be restricted to the deployment account/Region Harness,
runtime, memory, and default workload-identity directory ARN patterns.
Tag-on-create authorization also covers the managed child resources before
their IDs exist. Child memory and runtime names can use the parent Harness
name directly; verify returned ARNs when defining the resource prefixes.
- `HARNESS_ENGINE_CLAUDE_SDK_PROFILES_JSON`: alias-to-operator-owned Claude
  policy, for example `{"safe":{"model":"claude-example","cwd":"/workspace","permission_mode":"dontAsk"}}`.
- `HARNESS_ENGINE_CLAUDE_TOOL_BROKER_URL`: BFF service URL for selected MCP
  tools; defaults to `AUTHZ_SERVICE_URL`. MCP execution additionally requires
  the BFF's existing AgentGateway and signed agent-context configuration.
- `HARNESS_ENGINE_CLAUDE_WORKER_PROFILES_JSON`: private worker connections,
  for example `{"primary":{"url":"https://worker.example.test","token":"<worker-service-secret>","profile_id":"safe","tools_enabled":true}}`.
  Only profile aliases and capability flags appear in the public catalog.
- `HARNESS_ENGINE_EVENT_RETENTION_SECONDS`: TTL for replay events.

With the MongoDB backend, the Claude adapter mirrors the SDK's provider
transcript into `claude_session_transcripts`. CAIPE stores the opaque Claude
session ID in `harness_sessions`; the transcript is the other half of the
resume contract. Keeping both in shared storage lets another Harness Engine
replica resume the thread without depending on a container's local
`~/.claude` directory. The SDK's local working copy lives under `/tmp` and is
disposable.

### Claude SDK execution and MCP tools

- Agent Builder offers **Claude Agent SDK** and **Claude Code**. SDK operator
  profiles select local execution inside Engine or a separate worker.
  **Show advanced runtimes** exposes the SDK-over-ACP adapter. Existing saved
  runtime IDs, profiles and conversation bindings remain unchanged.
- Operator profiles own model credentials, model ID, workspace root and SDK
  permission mode.
- SDK built-in shell/filesystem tools and settings discovery are disabled.
  Each binding gets its own working directory. These directories provide
  separation, not an operating-system sandbox.
- Selected MCP tools use an in-process SDK MCP server. Calls return through
  the BFF under the original caller and real agent, then through AgentGateway.
  Every list/call rechecks current agent use, conversation write, enabled
  servers, pinned tools and current tool grants. MCP credentials stay in CAIPE.
- A missing caller provider connection or server grant does not abort an
  otherwise authorized chat. The broker keeps those pinned tool IDs with
  connection-required or access-denied descriptions, without provider schemas
  or data. Calls still require the caller's live server and tool grants.
  Authentication failures return MCP tool errors without retries or another
  user's credentials; invocation denials and unknown upstream failures still
  fail closed.
- SDK MCP tools currently require `approval_policy: "never"`; Agent Builder
  explains this when tools are selected. Approval-dependent blueprints are
  rejected. Side-effecting tool calls are sent once and never retried after an
  ambiguous response.
- Text, reasoning, tool start/end and native session changes enter the same
  canonical durable event log used by the web UI, Slack and Webex gateway.

### Remote Claude workers over ACP

```mermaid
sequenceDiagram
    participant UI as Web UI / bot
    participant Engine as Harness Engine
    participant Worker as Private worker
    participant Agent as SDK or Claude Code ACP
    UI->>Engine: Start a durable run
    Engine->>Worker: ACP initialize, session/new or session/resume
    Engine->>Worker: session/prompt (same run ID, replay cursor)
    Worker->>Agent: SDK call or ACP over stdio
    Agent-->>Worker: Text and tool updates
    Worker-->>Engine: session/update and final prompt result
    Engine-->>UI: Persisted canonical events
    Note over UI,Worker: Subscriber disconnects do not cancel the producer
```

- Deploy the provider image with `python -m harness_engine.claude_worker`.
  Configure MongoDB, local SDK profiles, provider credentials, the BFF tool
  broker URL and a worker-specific `HARNESS_ENGINE_INTERNAL_TOKEN`.
- The parent uses ACP v1 at `POST /acp`. Match the token and local profile ID
  in `HARNESS_ENGINE_CLAUDE_WORKER_PROFILES_JSON`. Only operators select
  endpoints, commands, model credentials and workspace roots.
- Set `tools_enabled: true` only for a Claude worker with its broker configured.
  Use private networking or HTTPS for service and delegated caller credentials.
- SDK transcripts, admission records and event journals use the configured
  MongoDB database with a `_claude_worker` suffix. Replicas share this database
  and profile policy. SDK session continuation survives container replacement
  without a local transcript volume.
- Parent admission retains the original `run_id`. A transport disconnect
  reattaches to the same admitted prompt and resumes from its committed cursor;
  it never dispatches a second producer. Completion requires the full event tail
  and a confirmed worker drain. Stop/status remain available after event expiry.
- A lost producer requires operator reconciliation. In-flight process takeover,
  portable file workspace leasing, subagents and interactive tool approvals are
  unsupported.

#### ACP network transport contract

[ACP v1](https://agentclientprotocol.com/protocol/v1/transports) standardizes
stdio and permits custom transports. **This private HTTP/NDJSON transport is
not the proposed Streamable HTTP transport.** It requires the negotiated
`caipe.io/harness` extension and is not a generic public ACP endpoint.

- Authenticate each request using the worker service bearer and original
  `X-Harness-Engine-Subject`; delegate tool credentials only in
  `X-Harness-Caller-Token`. Credentials never appear in ACP notifications.
- Call `initialize` with `protocolVersion: 1`, then send
  `ACP-Protocol-Version: 1` on session requests. HTTP is stateless; every request
  repeats authenticated identity and negotiated protocol version.
- `session/new` / `session/resume` carry the admitted `RunContext` in
  `params._meta["caipe.io/harness"].context`. The session ID is the opaque
  Engine binding ID. Worker policy overrides client workspace and MCP choices.
  `session/load` is not advertised: UI history comes from the Engine journal.
- `session/prompt` returns newline-delimited JSON-RPC `session/update`
  notifications followed by its final response, after the producer drains.
  Blank lines are transport heartbeats. No prompt receipt is treated as completion.
- Each update carries the sequenced canonical event in
  `params._meta["caipe.io/harness"].event`. Canonical events without an ACP v1
  representation use `_caipe/event`. Reattach using the original context and
  `_meta["caipe.io/harness"].after`; the prompt ID remains the run ID.
- `session/cancel` is a notification with `sessionId` and extension `runId`.
  `_caipe/run_state` is the extension request for metadata and drain confirmation.
  Both check subject, run and session scope independently of retained events.
- The old `/api/v1/worker/runs` endpoints remain for rolling upgrades. Upgrade
  workers before the Engine; the new Engine requires ACP and does not silently
  fall back to legacy execution.

#### Claude (ACP) in Agent Builder and chat

Select **Claude (ACP)** and an operator profile to use the native builder,
conversation UI, tool timeline and refresh recovery. The session panel explains
shared-viewer access. See [authentication and authorization](../../docs/docs/architecture/claude-acp.md).

#### Experimental Claude Code ACP worker

The [upstream Claude ACP adapter](https://github.com/agentclientprotocol/claude-agent-acp)
is built on the Claude Agent SDK. This optional backend runs that executable
inside the remote worker; it does not introduce another browser session manager.

- Build with `ai_platform_engineering/harness_engine/build/Dockerfile.claude-acp`.
  It pins `@agentclientprotocol/claude-agent-acp` to `0.100.0` and uses the
  Python ACP SDK for the local stdio connection.
- Set `HARNESS_ENGINE_CLAUDE_ACP_COMMAND` to a JSON argv array; the image already
  supplies its installed executable. Set the parent's worker profile
  `runtime` to `claude_code_acp`. Set `tools_enabled: true` when the worker
  has its CAIPE tool broker configured.
- Keep the same MongoDB settings and mount a persistent volume at the profile's
  workspace root (for example `/workspace`). Each binding has a separate
  directory and `CLAUDE_CONFIG_DIR`; `session/load` reloads the provider transcript
  after a process restart. These files are **not** mirrored by the Python SDK's
  Mongo transcript store. Pin the worker to its volume; automatic cross-worker
  continuation is not certified for this backend.
- `HARNESS_ENGINE_CLAUDE_ACP_TOOLS` is an operator-owned JSON allowlist, empty by
  default. Settings discovery and permission bypass are disabled; interactive
  permission requests are declined. Selected MCP bindings use a run-scoped
  loopback MCP bridge to the existing caller-authorized CAIPE broker and
  AgentGateway. User and service credentials are not passed to the Claude process.
- No OpenShell or per-session Kubernetes pod allocation is implied. Run a
  non-root worker with only its own credentials and an isolated workspace.
  Directories alone do not provide operating-system sandboxing.

#### Opt-in PR research profile

A `claude_code_cli_acp` worker can opt a local operator profile into
research through `HARNESS_ENGINE_CLAUDE_SDK_PROFILES_JSON`:

```json
{"research":{"model":"example-model","cwd":"/workspace","permission_mode":"dontAsk","research":{"max_seconds":900,"max_external_tool_calls":100,"max_budget_usd":5}}}
```

- Point a parent worker alias at this local profile and select it in Agent
  Builder. Set the agent's maximum turns to 100 (at least six are required).
  Choose a provider-supported reasoning model. Existing profiles stay unchanged.
- The worker performs **Investigate → Challenge → Report** in one native session.
  Intermediate answers are thought/progress events; only the gated final report
  becomes an assistant answer. Each later pass resumes the same session.
  A rejected report receives the exact missing evidence and next unread offsets,
  with up to `max_report_repairs` corrective attempts (default two) inside the
  same shared turn, cost, and time budgets. A model's `complete=true` is not
  sufficient to publish. Confirmed native formatter output is validated even
  when the CLI result envelope omits its structured-output field.
- The gate requires successful source inspection in both initial passes, the
  same PR head fetched in both passes, a fetched diff, a complete changed-file
  inventory, and a report accounting for that exact inventory and head. A PR
  URL in the task must match the inspected target. This profile handles one PR
  per run; it does not certify semantic correctness or exhaustive verification.
- With `HARNESS_ENGINE_CLAUDE_CLI_ISOLATION=landlock`, native `Read`, `Grep`, and
  `Glob` operate inside existing OS isolation. On hosts without Landlock ABI 6,
  an operator can instead select `artifacts`: this mode accepts only research
  profiles with an empty native-tool allowlist and enables **only the scoped
  artifact reader**, not native filesystem, shell, or edit tools. It is a tool
  capability boundary inside the worker container, not a per-session OS sandbox.
  Do not use it for untrusted executables or generic coding tools.
  Helm accepts this explicit mode as `harnessEngine.workers.cli-acp.isolation=artifacts`;
  the worker rejects non-research profiles or any native tools before execution.
- The read-only `research.read_artifact` MCP tool can access only this workspace's
  `.claude/projects/**/tool-results` files, up to 16 MiB. It decodes JSON content
  wrappers and returns bounded character pages, offsets, and a content hash.
  Anchored directory descriptors refuse symlinks at every component, including
  directory-swap races; this reader does not depend on Landlock for path safety.
  Saved large outputs must have contiguous, complete page receipts before a
  verified report can be released. JSON escaping is decoded, never blindly
  rewritten in source text.
- Model turns, CLI-reported dollar cost, and the deadline are shared across all
  passes. MCP dispatch is capped before broker invocation. A deadline terminates
  the CLI; already dispatched operations retain the existing drain semantics.
  The cost setting is a CLI budget, not a billing guarantee.
  Resumed CLI results include prior session spend: use the highest reported
  total, never sum pass totals. Earlier chat spend counts conservatively toward
  the research allowance. A result at or above that allowance is withheld.
- Budget, evidence, or structured-report failures produce **Research incomplete**,
  never a verified final report. Cancellation stops later passes. Ordinary CLI
  chats keep their single-pass behavior and default tool allowlist.
  Phase usage receipts retain only the phase, model turns, CLI-reported cost,
  and a whitelisted stop classification; provider error bodies and credentials
  are not exposed. Turn/cost/schema limits have distinct incomplete notices.
- Give a review agent only its needed read tools. The profile does not add shell,
  edit, or repository-write tools. Tests can be inspected; execution requires a
  separately authorized tool and must not be inferred from reading test code.
- Engine events and native transcripts retain progress across browser disconnects.
  Automatic takeover of a running research process after worker loss is not
  implemented; the existing worker/session recovery rules still apply.

#### Claude Code CLI process isolation

The `claude_code_cli_acp` worker defaults to `HARNESS_ENGINE_CLAUDE_CLI_ISOLATION=landlock`.
Helm sets this through `harnessEngine.workers.cli-acp.isolation: landlock`.
Upgrade the CLI worker image together with the chart; older images cannot enforce this setting.
The SDK and SDK ACP workers retain their existing behavior.

The CLI image includes a native launcher that applies Linux Landlock **ABI 6+**
and an additional seccomp filter before starting the ACP adapter, CLI, or any
descendants. Startup exercises enforcement; missing support prevents readiness.
No root, user namespaces, additional capabilities, node changes or Kubernetes
pod-creation permissions are required. The existing `RuntimeDefault` seccomp,
read-only root filesystem and dropped capabilities remain in place.

| Control | Enforced boundary |
| --- | --- |
| Files | Worker-owned canonical workspace, private `HOME`/`.claude`/temporary directory; required image runtime files are read-only. Sibling workspaces, sensitive `/proc` files and arbitrary credential mounts are not readable. |
| Processes | Inherited Landlock signal scoping; seccomp denies ptrace, cross-process memory/FD access, shared System V IPC and escape from the worker's process group. Container init and the worker drain descendants. |
| Networking | TCP connects only to the worker broker and operator proxy **ports**; TCP binds, UDP, Unix sockets and alternative socket protocols are denied. The trusted worker resolves the proxy before launch. |
| Credentials | Caller JWTs stay in the broker. The CLI receives a run-scoped capability; each MCP call retains current caller/agent authorization and capabilities are revoked at turn end. |

Configure one HTTP egress proxy through `HTTPS_PROXY`/`HTTP_PROXY` (and matching
lowercase variants if present). Embedded proxy credentials are rejected.
The Helm worker egress service supplies this configuration. Landlock port rules
are **not destination or domain rules**: retain enforced NetworkPolicies, the
egress proxy's domain policy and authenticated local endpoints. Arbitrary direct
networking, local listening servers and Unix-socket tools are intentionally unsupported.

This is shared-kernel hardening, not a microVM or a guarantee against resource
exhaustion. File metadata visibility is not fully hidden. Model-provider secrets
explicitly supplied in the CLI environment remain visible to that CLI; they are
not user JWTs. Credential-file based provider login is not automatically mounted
through this boundary. Review operator runtime mounts; never mount secrets into
the image runtime paths allowed read access by the launcher.

An operator may explicitly set `harnessEngine.workers.cli-acp.isolation: disabled`
(or the matching environment variable outside Helm) for a separately trusted
single-user environment. There is no automatic fallback. Do not disable isolation
to work around an unsupported kernel on a shared worker.

`deploy/harness-engine/smoke-image.sh IMAGE claude-cli-acp-worker` runs the real
kernel denial tests and real CLI/ACP/MCP/resume tests against a local model fixture,
with no external model credentials. Tests require a Linux host exposing ABI 6;
failure is not skipped. Include these checks when upgrading the node kernel,
container runtime, Claude binary, or launcher policy.

The optional [worker overlay](../../deploy/harness-engine/compose.claude-sdk.yaml)
adds a worker to the Deep Agents overlay together with the shared
[egress overlay](../../deploy/harness-engine/compose.worker-egress.yaml), loaded once. It is also a template for a separate
worker host; replace its URL with that host's private HTTPS endpoint.

The UI BFF requires:

- `HARNESS_ENGINE_URL`, for example `http://harness-engine:8010`.
- `HARNESS_ENGINE_INTERNAL_TOKEN`, matching the service value.

Run locally:

```bash
uv sync --all-extras
uv run uvicorn harness_engine.main:app --host 0.0.0.0 --port 8010
```

Quality gates:

```bash
uv run ruff check src tests
uv run pytest -q
```

## Opt-in Deep Agents integration

- Install Python 3.14 and run `uv sync --python 3.14 --extra deep-agents`
  from `ai_platform_engineering/harness_engine`, or build
  `ai_platform_engineering/harness_engine/build/Dockerfile.deep-agents` from the
  repository root. Provider-only installations retain their existing image.
- Enable `HARNESS_ENGINE_DEEP_AGENTS_ENABLED=true` on both Engine and BFF.
  Configure `HARNESS_ENGINE_URL` and the matching internal token on the BFF.
- Engine reads the **same application database** as Dynamic Agents through
  `MONGODB_URI` / `MONGODB_DATABASE`. Its run/version database uses the separate
  `HARNESS_ENGINE_MONGODB_*` settings.
- Preserve `CHECKPOINT_COLLECTION`, `CHECKPOINT_WRITES_COLLECTION`, per-agent
  backend overrides, GridFS configuration, model configuration and middleware
  settings. The adapter calls the existing runtime rather than building a second
  graph implementation.
- Configure `AUTHZ_SERVICE_URL` to the BFF/CAS. SSO/delegated bearer authentication
  is required for Engine execution. Each run rechecks agent use and native child
  agent access; downstream MCP authorization continues to use the current bearer.
- Local attachment storage must be writable and shared by Engine replicas and
  the compatibility service. Use a shared volume for a single-host deployment,
  or the existing S3 attachment backend for multiple hosts.

An optional Compose overlay selects published images for both upgraded producers
and the UI without changing the default install profiles:

```bash
# Configure SSO, model access, secrets and HARNESS_IMAGE_TAG in .env first.
# Add harness-engine to your existing profile list; keep dynamic-agents enabled.
docker compose --env-file .env \
  -f docker-compose.yaml \
  -f deploy/harness-engine/compose.deep-agents.yaml \
  --profile harness-engine up -d harness-engine dynamic-agents caipe-ui
```

For explicit source builds and image overrides, see the
[deployment guide](../../deploy/harness-engine/README.md).

The compatibility service remains required for management and file APIs. Do not
retire it as part of enabling Engine execution. Upgrade both producers before
migration so they enforce the same `execution_thread_leases` ownership fence.

### Migration and rollback

- Eligible, writable legacy Deep Agents chats expose **Migrate to Harness Engine** in the chat panel. The UI checks eligibility without creating a run, requires confirmation, and preserves the composer draft. **Resume migration** recovers an interrupted handoff using its original transition.
- Migration checks both Engine reservations and native producer leases. An active execution must finish or stop before the handoff; a concurrent producer is also blocked by the native ownership fence.

- New unbound chats use Engine when the BFF flag is enabled.
- Existing native checkpoint IDs stay unchanged. Automatic adoption of an
  unbound native context additionally requires
  `HARNESS_ENGINE_DEEP_AGENTS_ADOPT_EXISTING=true`; the default is `false`.
- Already pinned compatibility sessions use an explicit, authenticated
  `POST /api/harness-engine/sessions/migrate` with
  `{ "agent_id": "example-agent", "conversation_id": "example-thread", "action": "adopt" }`.
- `action: "rollback"` hands the same native thread back to the compatibility
  service. Stop the active run first. The operation blocks new gateway dispatch,
  reserves the native thread, reads its persisted interrupt, and changes the
  producer owner only after successful reconciliation. Failed inspection retains
  the previous producer owner. A late producer from the old runtime is rejected.
- A timeout or BFF restart retains the handoff fence. Repeat the authenticated
  migration request with the same action to observe and finish the original
  reconciliation run. Recovery never submits a new prompt or approval.
- Pending forms and tool approvals stay in LangGraph checkpoints. Adoption reads
  them before executing a new prompt. Responses identify the exact saved
  interrupt; replayed approval keys return the original run without executing
  the tool again.
- Clear creates a new native epoch and retains Engine routing ownership. Old
  checkpoints and files remain available as history. An Engine outage cannot
  silently restore the pre-clear native context.
- A process killed during a dispatched turn leaves a durable reservation. There
  is no automatic takeover or timeout-based lease stealing. Reconcile the native
  state before operator recovery; an ambiguous dispatched approval is fenced as
  degraded and cannot be replayed as a fresh start.

### Recovering a stopped producer

- Lease release drains in-flight Mongo writes despite repeated cancellation and
  retries transient storage failures. A persistent failure retains the fence and
  logs its exact lease key and run ID.
- Stop **all** Engine and compatibility producer replicas before manual recovery.
  Confirm the recorded run has stopped; inspect its checkpoint and pending tool
  approval. Never clear a live or ambiguous producer's reservation.
- After inspection, use the application database to release only that stopped
  reservation, preserving execution ownership:

  ```javascript
  db.execution_thread_leases.updateOne(
    { _id: "lease-key-from-log", active_run: "stopped-run-id" },
    { $set: { active_run: null } }
  )
  ```

- If a BFF died during an agent save, stop all BFF replicas, compare the agent's
  saved publication pointer and tool/team grants, and reconcile those grants
  before deleting that agent's `agent_mutation_locks` record. There is no TTL
  takeover of an in-progress cross-service save.

### Builder and publication

- Effective capabilities control model, tools, knowledge, skills and native
  feature controls. Advanced panels use bounded schemas and a host-owned renderer
  allowlist; descriptors cannot supply executable UI.
- Existing subagents remain native Deep Agents subagents. They do not invoke
  other harnesses. Middleware remains a Deep Agents extension.
- The BFF validates references and prepares an immutable execution version before
  updating agent metadata. `execution_blueprint_version` in the agent document is
  the publication pointer. New sessions use that pointer; existing sessions keep
  their pinned version. Unpublished prepared versions are not selected by the
  gateway. A per-agent mutation fence serializes permission changes and pointer
  commits; stale edits fail before permission changes. A subsequent prepare uses
  the latest Engine revision, so an unpublished version cannot block retries.
- The builder asks users to acknowledge that a harness change applies to new
  conversations, while incompatible saved settings remain available for review.

### Validation

- Engine: from `ai_platform_engineering/harness_engine`, run
  `uv run --python 3.14 --extra deep-agents --extra dev pytest -q`.
- Runtime: from `dynamic_agents`, run
  `uv run --python 3.14 --project ../harness_engine --extra deep-agents --extra dev pytest -q tests`.
- Translated SSE uses `sequence.subframe` cursors. Reconnect reconstructs
  translation state from retained canonical events and skips delivered
  subframes. A missing retained prefix fails explicitly.
- Live transport/checkpoint E2E: `tests/harness_engine/live_e2e.py` accepts an
  isolated BFF URL, a private OIDC fixture file and a private environment file.
  `--engine-container` optionally restarts only the named test Engine.
- Chromium: `tests/harness_engine/browser_e2e.cjs` uses real SSO and the live chat
  UI. Supply `CAIPE_UI_BASE_URL`, `HARNESS_E2E_FIXTURE` and `HARNESS_E2E_REPORT_DIR`.
- Live fixtures are environment-owned secrets, not repository files. The fixture
  JSON supplies `client`, `secret` and `password` for the isolated OIDC client
  and `test-admin` / `test-user` identities. The environment file supplies
  `OIDC_ISSUER` and `HARNESS_ENGINE_INTERNAL_TOKEN`. Provision their agent and
  conversation permissions in the existing authorization service.
- `--replica-url` optionally exercises checkpoint resume, competing admission
  and cancellation through a second Engine replica sharing the same databases.
  The browser checks persisted transcripts/forms and refresh before the first
  assistant token; recovery subscribes to the admitted run without reposting.
- The deterministic model fixture in `tests/harness_engine/model_stub.py`
  replaces only model inference. OIDC, CAS/OpenFGA, BFF, Engine, graph execution,
  tools, checkpoint persistence and event replay remain real.
- These tests do not certify model quality or live Slack/Webex delivery. App-owned
  assistants retain their own declared stream and lifecycle.


### Manage Claude operator profiles in Agent Builder

Platform administrators can choose **Manage operator profiles** next to the
operator profile picker for Claude SDK, remote SDK, SDK ACP, and CLI ACP agents.
Creating a profile requires both `admin_ui:admin` and platform
`system_config:admin`. Publication is audited by the BFF.

- Choose an existing deployment-owned worker configuration.
- Enter a unique profile ID suffix (for example `100`) or a full `managed-`
  ID. The dialog previews the stored ID and adds the prefix once. Set the
  display name, execution model ID, and default maximum turns (1–100). Use a model ID supported by the worker's
  existing provider; publication does not probe model availability.
- Invalid IDs, duplicate IDs, model-ID syntax, and turn limits are checked
  before submission. Server validation errors identify the field. Reloading
  the profile list preserves the current draft.
- Select the new profile and save the agent. New conversations use that
  configuration; existing conversations retain their pinned agent version.
- If creation succeeds but selection fails, **Retry selection** selects the
  saved profile without publishing it again or discarding the agent draft.
- Changing profiles updates the displayed turn default. Only an explicit author
  override carries across profile selections.
- To revise a profile, copy its settings and publish a new ID. Profiles are
  immutable and cannot retarget an existing conversation.

Profiles persist in `harness_claude_profiles` in the Engine database. Engine
replicas refresh them before catalog, validation, publication, and run admission.
Environment profiles remain the default; no migration or Helm change is required.
Managed profiles inherit the base worker's credentials, endpoint, workspace,
permission mode, native-tool allowlist, and isolation policy. Those settings
cannot be changed in the editor. Agent authors may override the profile's turn
**default**, within the same 1–100 bounds; this is not a mandatory minimum duration.

Upgrade both the Engine/UI and workers before using managed remote profiles.
Workers advertise support for the authenticated operator-model field; older
workers still work with deployment profiles but reject managed profiles before
execution. The Engine derives the model from the persisted admin profile, not
from an agent author's draft or per-turn override. Worker model discovery is
read-only and authenticated; unavailable or older workers may not display their
base model. Model policy updates do not grant any additional MCP permissions.

### Harness-owned subagents

Deep Agents supervisors can select published Claude SDK, remote SDK, SDK ACP,
Claude Code CLI ACP and AgentCore agents as compiled subagents. Harness Engine
admits an independent child run using the child's published version, prompt,
operator profile and session manager. No extra model or new worker is needed.
This requires Engine execution; the compatibility service rejects these
references instead of reconstructing a different model.

- Caller agent-use authorization is checked at graph construction and each invocation.
- Cached graphs resolve caller identity at invocation; credentials never enter graph state.
- Each delegated task has a separate, deterministic conversation/request identity.
- Child text and tool start/result events stream inside the delegated task; only
  its final report returns to the supervisor. Child events remain in the Engine journal.
  Progress snapshots are cumulative and bounded separately from the final report.
  A report requires explicit `result.updated.final_content`: SDK workers use the
  native SDK result, CLI ACP workers use the prompt response's
  `_meta["caipe.io/harness"].final_content`, and managed AgentCore uses the
  `messageStop: end_turn` boundary. Custom AgentCore SSE needs a JSON `result` or
  `response` string; plain deltas remain streamable but cannot certify a final report.
  Other ACP executables must supply the same optional metadata for delegation.
  Without it, direct chat is unchanged and the supervisor receives an explicit
  no-retry error instead of preamble text presented as a completed report.
- `SubAgentRef.timeout_seconds` defaults to 120 (1–600). Stop/deadline requests
  child cancellation through the existing adapter; uncertain workers keep their reservations.
  Caller cleanup waits at most 100 ms; Engine retains an asynchronous reconciliation
  task to cancel a late admission, including a committed run with a delayed receipt.
  Reconciliation lasts for the Engine process lifetime; crash recovery is not added.
- Existing Deep Agents children and A2A settings keep their current execution paths.
- ACP interactive permissions remain declined. A paused child is reported to the
  supervisor as requiring attention; parent-driven child approval/resume and
  automatic recovery of a failed parent are not implemented by this bridge.

## Optional Scope tracing

Scope and Langfuse are independent. Existing `ENABLE_TRACING` and `LANGFUSE_*`
settings retain their meaning for the Dynamic Agents Langfuse integration.

| `ENABLE_TRACING` | `SCOPE_TRACING_ENABLED` | Enabled backends |
| --- | --- | --- |
| false | false | Neither |
| true | false | Langfuse, with its existing credentials |
| false | true | Scope, without Langfuse credentials |
| true | true | Both independently |

Scope is disabled by default. To opt in on the coordinating Engine process:

```sh
SCOPE_TRACING_ENABLED=true
SCOPE_OTLP_ENDPOINT=http://collector.example.test:4318
SCOPE_SERVICE_NAME=agent-runtime
```

`SCOPE_OTLP_ENDPOINT` is an OTLP/HTTP base URL; the exporter appends `/v1/traces`.
It never reads Langfuse credentials or generic OTLP authorization headers. Changes
require a process restart. Helm exposes these settings through
`harnessEngine.engine.env`; standalone Dynamic Agents uses `dynamic-agents.config`.
Enable export on the coordinator, rather than also enabling it on remote worker
copies of the same run. This initial integration collects remote providers'
reported tool events, not their unreported internal model activity.

The coordinator owns one Scope session per admitted run. Browser disconnects and
idempotent admission retries do not create additional sessions. In-process Deep
Agents reuses that session; standalone Dynamic Agents creates one per invocation.
Paused invocation segments close with outcome `paused`; a resume creates a new
segment correlated by conversation ID. Unconfirmed remote execution does not emit
a completion marker. Agent spans, reported tools, and Deep Agents model callbacks
use the span names and attributes expected by Scope's normalizer.

Export is asynchronous and best-effort, using a private tracer provider that does
not replace Langfuse's global provider. By default Scope captures identifiers,
timing, outcomes, model names and available token usage, excluding prompts,
responses, reasoning, tool arguments/results, skill contents and exception text.
In-process Deep Agents can separately opt into
[selected visible content capture](../dynamic_agents/README.md#visible-content-for-cognitive-assessment)
for content-based assessment. Remote canonical tool events remain metadata-only.
Scope and Langfuse traces need not be identical: they retain their own
instrumentation and exporter behavior.
