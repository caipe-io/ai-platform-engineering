---
sidebar_position: 6
---

# Chat workspace

Dynamic-agent chats have a resizable workspace panel to the right of the
conversation. It opens by default with **Agent Teams** selected as the
first tab, followed by **Agent info**. Collapse it to an icon rail or select an
icon to reopen a specific section.
On narrow screens, the workspace stacks below the conversation.

The **Agent Teams** tab contains:

- **Agents:** Primary and the agents joined to this chat, with handles and runtime icons.
- **Tasks:** the latest task list published by the primary agent,
  restored from saved stream events after refresh. Empty task sections stay hidden.
- **Workspace files:** files published to the conversation's existing filesystem
  API, with refresh, preview, and download. This is not a browser for the remote
  worker's entire filesystem. Access errors are distinguished from empty lists.

The **Agent info** tab preserves configuration, context usage, chat export,
and session refresh. Read-only viewers cannot refresh the session.

## Optional experimental features

**Agent Coordination** and **Team handoffs** are experimental and enabled by
default. They grant no agent or tool permissions and still require Harness Engine.

| Control | Effect |
| --- | --- |
| Admin → Platform defaults → Agent Coordination | Enable/disable joining agents, direct mentions and new participant turns at runtime |
| Admin → Platform defaults → Team handoffs | Independently enable/disable automatic assignments; manual mentions remain available |
| `AGENT_COORDINATION_ENABLED=false` | Deployment ceiling: disable coordination, including team handoffs |
| Admin → Platform defaults → Agent Team activity | Restore Classic reply cards at runtime; execution is unchanged |
| `AGENT_TEAM_ACTIVITY_ENABLED=false` | Deployment ceiling: keep Classic presentation |
| `AGENT_TEAM_HANDOFFS_ENABLED=false` | Deployment ceiling: disable automatic handoffs, keep manual participants |
| Admin → Platform defaults → Sandbox teammates | Off by default. Let `@team` turns include [sandbox teammates](#sandbox-teammates) |
| `AGENT_TEAM_SANDBOX_ENABLED=false` | Deployment ceiling: no sandbox teammates |

Set environment variables on the UI/BFF container, or use Helm:

```yaml
caipe-ui:
  config:
    AGENT_COORDINATION_ENABLED: "true"
    AGENT_TEAM_HANDOFFS_ENABLED: "false"
```

- Deployment changes take effect after a container restart/Helm rollout. Admin
  switches are persisted in `platform_config.agent_coordination` without a restart.
- Deployment `false` cannot be overridden by Admin. Otherwise the runtime switch
  applies; missing values default to enabled.
- Open chats refresh capability controls within 10 seconds or on window focus.
  With coordination off, the panel shows Agent info and the composer uses the
  primary agent. Existing membership, history and separate sessions remain saved.
- Disabling either switch cancels queued handoffs. Active responses can finish,
  replay, resume a pending input or be stopped; disabling does not terminate them.
- Re-enabling restores the UI and saved membership. It does not revive cancelled
  queue items. A new ordinary owner message prepares automatic delegation through
  that owner's current sign-in; platform switches alone never start execution.
- Server admission and delivery checks apply to API callers too. UI hiding is not
  the enforcement boundary. Failed configuration reads do not enable coordination.

## Add an agent from chat

1. Open **Agent Teams → Add agent** as the chat owner.
2. Choose an existing enabled agent you can Use and a unique handle, for example `reviewer`.
3. Select **Join chat**. The primary agent and conversation URL stay unchanged.
4. Ask normally: Primary decides whether to delegate and returns one combined answer.
5. Start with `@reviewer` for a direct reply, or select a handle from `@` autocomplete.
   Multiple leading peer mentions produce independent replies. There is no mode selector.

The workspace lists every joined agent with its name, handle, runtime icon and
participation status. The composer displays recipient chips only for explicit mentions.

- Address several joined agents with consecutive leading mentions, for example
  `@author @reviewer Check this plan`. **To** shows every recipient. Each unique
  recipient receives the same prompt and attachments as an independent turn.
  Stacked live cards show each reply, tool activity and input state separately.
  Body mentions are references; only the leading block routes the message.
- Autocomplete inserts at the caret, including a second mention. Backspace or
  Delete removes each recognized mention as one object and preserves other text.
- Multiple explicit recipients start concurrently. A card's **Stop** affects only
  that agent. **Stop team** also marks queued handoffs stopped and requests all
  writable active runs to drain. Completion, errors, input requests and reconnects
  remain scoped to their own reply. **View activity** expands a compact card.
- When delegated work finishes, the delivery queue resumes Primary once with the
  request's attributed results. Its final answer is a normal chat response.
  Completed teammate activity collapses behind **View work**; intermediate
  assignment prompts are kept out of the user-message transcript.
- Paused input waits for your response. Failed assignments are included in the
  final answer. Expired sign-in or revoked access prevents new synthesis.
- The prompt is saved before each participant's admission. Refresh discovers
  and replays each admitted run without reposting it. A canonical per-agent/turn
  reply identity prevents duplicate subscriber rows. Legacy duplicates render once
  without deleting stored history. Retry addresses only the saved recipient.
- Primary mentions use blue. Joined agents receive distinct colors in saved
  membership order, consistent across autocomplete, the composer, messages and
  workspace controls. Handles remain visible; color never grants access or
  changes routing. Code, links, email addresses and unknown handles stay literal.
- Chat bubbles use a muted blue surface. Text selection has a separate pale-blue
  highlight with dark text so selecting prose or composer text remains visible.

- Membership is saved on the conversation and survives refresh. Up to eight
  additional agents can join. A configured subagent remains a different concept:
  the primary runtime delegates to it through its task tool.
- Each attached agent has a separate Harness Gateway binding and Engine session.
  The agent receives addressed messages and its own session history. Earlier chat
  messages and other agents' workspace files are not copied automatically.
- Existing native conversations must migrate to Harness Engine before adding
  participants. Attachment never silently replaces a native checkpoint.
- Chat sharing grants no agent, tool, credential, or sandbox permission. Every
  invocation checks the current caller's agent Use access and conversation write
  permission. Only the owner can attach agents; app-owned assistants and automated
  run histories do not support attachment.
- Assistant/user turns save the actual recipient. Refresh recovery, replay,
  pending input, Stop and retry use that identity, not the current composer
  selection. Shared replay checks saved chat membership before issuing an Engine
  read scope.
- Each participant admits one turn at a time across callers and BFF replicas.
  Peers can run concurrently. A Mongo admission fence retains ownership through
  browser disconnects; a participant's previous run must be terminal before its
  next turn starts. Paused runs must be resumed or stopped. Provider-native
  producer fences remain enforced if adapters share a native thread. A lost acknowledgement can be repaired by
  status replay; an admission with no confirmable Engine run fails closed and
  requires operator reconciliation, never automatic prompt replay.
- Earlier-turn editing is disabled after another agent joins: rewinding just one
  provider would strand the other participants' state. Send a follow-up instead.
- Arbitrary sandbox/BYO-session attachment, participant removal and shared
  workspace mounting remain separate work.

## API and storage

- `GET /api/chat/conversations/:id/agents`: authorized membership, owner-management
  capability, and Engine availability; no credential or agent-config grants.
- `POST /api/chat/conversations/:id/agents`: `{ agent_id, handle }`; owner + target
  Use checks, enabled runtime validation, reserved/unique handles and an atomic
  bounded Mongo update. Does not alter Agent Builder definitions.
- `conversations.coordination_agents`: saved handles and audit attribution.
- `chat_coordination_admissions`: chat-wide admission generation, request identity
  and admitted run ID. No access tokens are stored in membership or admission rows.

Opening or collapsing the workspace does not start, stop, or replace a run.

## Team coordination and handoffs

- **Mentions** is the default: you choose which agent responds, using the
  composer **To** picker or `@handle`.
- Both response modes remain visible as buttons with short descriptions. The
  active mode has a blue outline, tinted surface and checkmark. The composer is
  the single recipient-selection control; the workspace shows the participant roster.
- Detailed delegation limits and sign-in behavior remain in the info tooltip.
- The chat owner can enable **Team coordination** in the right workspace panel.
- Deep Agents and Claude SDK/ACP/CLI workers then receive `handoff_to_agent`.
  AgentCore can receive assignments; its remote runtime must implement a compatible
  tool to originate them.
- The tool advertises other joined agents' names and handles to each agent,
  including the primary. It does not advertise their tools or share their files.
  Only Team mode advertises the roster through the handoff tool. The workspace
  roster remains visible in both modes.
- The tool accepts a joined handle and a self-contained assignment. It queues work
  durably and returns an assignment ID. The receiving run starts after the sender
  completes. No model-output mention parser silently launches work.
- The panel shows queued, working, completed, stopped or failed assignments.
  Assignment results appear in the shared transcript. Use the composer **To**
  picker or `@handle` to address a follow-up.
- Each agent retains its separate session. Only the assignment text is transferred;
  transcripts, sandbox files and credentials are not automatically shared.
- A chain allows at most eight assignments and four hops. Identical assignments
  from the same parent run deduplicate. Normal per-chat admission still serializes
  execution across participants and browser sessions.

### Authorization and recovery

```mermaid
sequenceDiagram
  participant Agent
  participant BFF as CAIPE BFF
  participant Queue as Durable delivery
  participant Gateway as Harness Gateway
  Agent->>BFF: handoff_to_agent(handle, message) with caller token
  BFF->>BFF: Check active run, owner policy, membership and Use
  BFF->>Queue: Reserve bounded idempotent assignment
  Queue->>BFF: Parent completed; claim fenced delivery lease
  BFF->>BFF: Resolve original encrypted login; recheck chat and both agents
  BFF->>Gateway: Start target with stable request ID and user identity
  Gateway-->>Queue: Durable run ID and terminal journal
  Queue->>BFF: Persist result in the chat
```

- Team mode is an explicit, owner-scoped authorization tied to that login's
  absolute lifetime. Queue records contain only its reference, never tokens.
- The worker uses the existing encrypted session store and serialized refresh
  mechanism. Revocation, logout, expiration or a failed access check stops queued
  work. There is no service-account fallback or copied refresh token.
- Chat sharing grants neither agent access nor tool/credential access. Every
  handoff rechecks both agents and conversation write permission. MCP calls keep
  the original user's existing CAS and connected-credential boundaries.
- Task delivery uses its own durable queue and leases. Human preferences and
  transport outages do not authorize or suppress execution.
- An ambiguous admission retries the identical Gateway request ID. Engine admission
  and the per-chat fence prevent duplicate work. Browser refresh does not own the
  task's lifetime; Engine restart may still interrupt an in-flight provider run.
- Stopping the sender cancels its queued assignments. Turning off team mode or
  changing its authorization generation invalidates queued work. Already active
  responses continue until explicitly stopped.
- Diagnostics expose status codes and participant handles, without prompts,
  provider errors or tokens. Assignment history expires after 30 days.
- This is bounded asynchronous handoff, not a conductor, distributed task board,
  shared filesystem or sandbox isolation. Existing container hardening and runtime
  security boundaries still apply.

## Agent Team activity views

- **Conversation:** teammate replies appear inline with avatars and runtime identity.
- **Grouped:** teammate work stays in an expandable activity section; finished work collapses by default. Primary's combined answer remains in the main conversation.
- Primary's combined answer is always shown in full, never clamped. Tools and workspace files stay outside the answer.
- Active avatars spin in the transcript and roster. Team progress and Stop team stay above the composer.
- Settings → Chat Behavior → **Agent Team activity** restores Classic reply cards per user. View preferences sync to the account. These switches change presentation only.
- Chats without joined agents keep their existing layout, including configured subagents; no migration is required.

## Remote A2A participants

1. Open **Add agent → Agent source → Remote A2A agent**.
2. Choose an enabled, approved registry entry and a unique `@handle`.
3. Join the chat. No Agent Builder definition or CAIPE worker container is created.
4. Address it directly, or let a Team-mode agent hand it an assignment.

```mermaid
sequenceDiagram
  participant UI as Chat
  participant BFF as Harness Gateway
  participant Engine as Harness Engine
  participant Remote as Registered A2A service
  UI->>BFF: Address @handle
  BFF->>BFF: Conversation write + agent Use
  BFF->>Engine: Admit isolated participant run
  Engine->>Engine: Recheck Use, live registry and credential source
  Engine->>Remote: A2A message with saved remote context
  Remote-->>Engine: Task, artifact snapshots and terminal state
  Engine-->>UI: Durable replay and final answer
```

- Registry administrators can connect approved entries. Existing entries acquire
  only organization-admin inheritance on first attachment. Other users need an
  explicit `agent:a2a-<registry-id>` Use grant; chat sharing grants none.
- Browser catalogs contain names and descriptions, never endpoints or credential
  references. Caller, saved-secret and connected-provider authentication reuse the
  existing credential resolver and same-origin destination protections.
- Sessions are isolated by caller, chat and participant. Remote `context_id` is
  persisted; remote `task_id` is recorded in events and input interrupts.
- Artifact snapshots stream in the tool timeline. The final answer is published
  once, so replacement artifacts cannot duplicate earlier prose.
- Accepted tasks are polled after the initial stream ends. An uncertain request
  is never resent automatically. Missing terminal proof retains the Engine
  reservation for operator reconciliation.
- **Stop** requests remote cancellation. The session becomes reusable only after
  remote cancellation or another terminal task state is confirmed.
- Input-required tasks pause with a reply form and resume the saved remote task.
  Authentication-required tasks use the same reply path after credentials are
  repaired in Connections. Never paste passwords or tokens into chat.
- This release receives assignments. A2A services need a separate, explicitly
  authorized bridge to initiate handoffs. Remote files, tools and model policy
  remain owned by the remote service; attachments and local execution overrides
  are unsupported.

### Find by skill

1. Open the chat workspace and choose **Add agent**.
2. Under **Agent source**, choose **Find by skill**. Open the **Skill** dropdown
   to browse or type a keyword such as `summar`. The dropdown also matches OASF paths.
3. Choose a match, set its chat handle, and select **Join chat**.

The picker shows approved Directory entries that you have permission to use
and that can still join the chat. Directory skills are matched against the
names in the OASF record. To add more teammates, repeat the search and join steps.

To enable the option, set `AGNTCY_DIRECTORY_URL` to the Directory HTTP gateway
origin and `AGNTCY_DIRECTORY_APPROVALS` to a JSON object mapping enabled remote
registry IDs to approved Directory record CIDs. Set these variables on the
CAIPE UI server. Use the same A2A endpoint in the registry entry and the
record's locators. Joining still uses the registry's existing permissions and
credentials.

### AgentBridge SLIM preview

An opt-in preview runs supported skills when the chat owner starts a message
with `@team`, for example `@team Review this draft`. Other messages go to the
primary agent as usual, and it can plan and hand off work on its own. `@team`
appears in the mention menu only when Team coordination is on and the chat has
joined at least one configured SLIM teammate. If the team can't run, the chat
says why instead of answering without it. The server checks Use permission and
Directory approval for each eligible teammate. The first run creates a
Substrate actor from its approved template. Later runs reuse the same actor for
that caller, chat, and teammate, and the broker suspends idle actors after
their work.

The six-skill demo joins a summarizer, reviewer, risk checker, action planner,
evidence verifier, and editor using **Find by skill**. The summarizer shares
the draft over AgentBridge SLIMRPC. The editor receives the other teammates'
contributions over SLIM, and the primary posts one combined reply.

Set `CAIPE_SLIM_TEAM_PROFILES` to a JSON object mapping namespaced remote agent
IDs to approved roles and mount the worker socket at `CAIPE_SLIM_TEAM_SOCKET`.
The SLIM worker invokes a private broker that provisions and calls the
corresponding Substrate templates. The broker holds the Substrate credentials.
Each team turn resolves the current roster and opens a private SLIM group.

#### Teammate identity and admission

Each `@team` turn admits teammates one by one; a refused teammate sits out and
the rest still run.

| Check (in order) | Refusal | Fix |
| --- | --- | --- |
| Owner may use the agent (OpenFGA `can_use`) | `DENY_NOT_PERMITTED` | Grant Use on the agent |
| Agent is a participant of this chat | `DENY_NOT_PARTICIPANT` | Add the agent to the chat again |
| Directory record is approved and the agent is enabled | `DENY_NOT_APPROVED` | Approve or enable it |
| A key and DID are bound to the agent | `DENY_NO_IDENTITY` | Provision and bind an identity |
| The bound record is the approved one | `DENY_RECORD_CHANGED` | Re-bind after a new approval |

- If OpenFGA can't answer, the whole turn stops (`DENY_PDP_UNAVAILABLE`).
- The primary's reply names unavailable teammates and why.
- Each teammate signs in to the shared SLIM node with a stable `did:key`; the
  worker checks the key matches the bound DID before inviting it.
- Removing an agent from the chat, or revoking Use, takes effect on the next turn.
- Every decision is audited as `agent_team_admission`, with no message content.

Set `CAIPE_SLIM_TEAM_IDENTITIES` to the bindings `provision_identity.py`
prints. Operator steps: `deploy/agentbridge-slim/README.md`.

#### Sandbox teammates

A role can be played by a CLI coding agent (Claude Code or Codex) in an
operator-run sandbox instead of an actor. Off by default; see the switches above.

- The binding names the sandbox: `"sandbox": {"tool": "codex", "listener": "<name>"}`
  next to its `did` and `cid` in `CAIPE_SLIM_TEAM_IDENTITIES`.
- The worker delegates the role to the sandbox, signed as the coordinator, and
  relays its notes to the other teammates. The sandbox admits only the coordinator.
- A sandbox has no tools and reaches only the SLIM node and the model gateway.
- A sandbox that times out (30 s), fails or gives no answer sits out; the turn continues.
- Agent Teams and the Team Room show what runs each teammate: Actor runtime,
  Claude Code sandbox or Codex sandbox.
- Each sandbox task outcome is audited as `agent_team_sandbox_task`, with no content.

Operator steps: `deploy/agentbridge-slim/sandbox/README.md`.

#### Team room

The chat owner sees a **Team Room** tab in the Workspace, between
**Agent Teams** and **Agent info**. Each `@team` turn switches the
Workspace to it, expanding a collapsed Workspace. Closing the room, or
choosing another tab, keeps it closed for that turn only; the next `@team`
turn switches to it again.

- **Graph:** one node per teammate (waiting, working, done, or sat out). Edges
  are dashed while work is sent and solid once SLIM confirms delivery. Replies
  between analysts arc within their row.
- **Feed:** messages with their recipients, replies, deliveries, and room
  notices. Filter by kind; select an item to highlight its edges.
- **Replay:** pick an earlier turn to replay its stored feed.
- **Reply round:** with two or more analysts, each reads its peers' notes and
  replies once before the editor runs. It is skipped when under 50 seconds
  remain. Set `CAIPE_SLIM_TEAM_DISCUSSION=false` to turn it off.
- Teammate text is hidden if your access to any teammate in the turn changed.

