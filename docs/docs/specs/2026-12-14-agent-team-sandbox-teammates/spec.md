# Feature Specification: Agent Team Sandbox Teammates

**Feature Branch**: `prebuild/feat/agent-team-sandbox-teammates`

**Created**: 2026-12-14

**Status**: Draft

**Builds on**: [Agent Team identity and admission](../2026-12-11-agent-team-identity/spec.md) and [Agent Team Room](../2026-12-11-agent-team-room/spec.md)

**Input**: "Optional sandboxed CLI teammates for Agent Teams. Let a chat's Agent Team include teammates that run a CLI coding agent inside an isolated sandbox, reached over the team's private messaging group, alongside today's teammates. Off by default, with its own admin setting and a deployment ceiling; ordinary chat and existing teams behave exactly as today. Each sandbox teammate has its own identity bound to an approved Directory record, accepts work only from the turn's coordinator, has no tools, and can reach only team messaging and the deployment's model gateway. Show which runtime plays each role. Address the gaps found in a validation spike: task text on a process command line, a per-turn locator file instead of a directory lookup, a result slot shaped for actor-runtime teammates only, and the turn's time budget."

## Overview

- **Problem**: every Agent Team teammate today is an actor on the platform's actor runtime, run by the team worker with rules over the message text. A team cannot include a model-backed coding agent, so its analysis is limited to what those actors can do. The identity spec left "teammates connecting to the messaging network themselves" for a later slice. A validation spike showed that a CLI coding agent (for example Claude Code or Codex) can take a role in an `@team` turn from inside a locked-down sandbox, but it needed hand-built wiring: role identities swapped in configuration, task text passed on a process command line, a locator file written for every turn, a result slot shaped for actor-runtime teammates, and labels that still called every teammate "(Substrate)".
- **Goal**: an administrator can let chats include **sandbox teammates**: teammates that run a CLI coding agent in an isolated sandbox, join the turn's private messaging group with their own identity, and answer only work the turn's coordinator sends them. The feature is off by default. With it off, or with no sandbox teammate in a chat, every chat and every team turn behaves exactly as it does today.
- **Shape of the slice**: the coordinator still runs the turn and owns its order (summary, analysis, one reply round, editing). For a role bound to a sandbox teammate, the coordinator sends that role's work over team messaging instead of to an actor, and relays the sandbox teammate's notes to the other teammates. Sandbox teammates have no tools; they answer from the task and their teammates' notes alone. Operators run the sandboxes; CAIPE does not create or schedule them in this slice.

```mermaid
flowchart LR
  owner[Chat owner] -->|"@team"| ui[CAIPE server]
  ui -->|admitted roster| coord[Team coordinator]
  coord -->|invoke| actors[Actor-runtime teammates]
  coord -->|signed task over the turn's group| sbx[Sandbox teammates]
  sbx -->|model calls only| gw[Model gateway]
  sbx -->|notes| coord
  coord -->|contributions + identities| ui
  ui -->|request + notes as data| primary[Primary agent]
```

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Administrators turn sandbox teammates on without changing existing chat (Priority: P1)

A platform administrator who has Agent Coordination on sees a separate switch for sandbox teammates, off by default. A deployment can also cap it off entirely. While it is off, nobody can add a sandbox teammate, and any existing sandbox teammate is shown as unavailable and sits out team turns. Ordinary chats and teams made only of actor-runtime teammates work exactly as before whether the switch is on or off.

**Why this priority**: the feature must be safe to ship to every deployment. Nothing else is acceptable if turning it on, or merely installing it, can change today's chat.

**Independent Test**: on a deployment with Agent Coordination on, run an ordinary chat message and an actor-only `@team` turn with the sandbox switch off, then on, then capped off by the deployment, and confirm all six results match today's behaviour; confirm sandbox teammates cannot be added while the switch is off.

**Acceptance Scenarios**:

1. **Given** a new deployment, **When** an administrator opens the Agent Coordination settings, **Then** the sandbox teammate switch is present and off.
2. **Given** the deployment ceiling for sandbox teammates is off, **When** an administrator tries to turn the switch on, **Then** the switch cannot be turned on and the reason is shown.
3. **Given** the switch is off, **When** a chat owner opens Add agent, **Then** no sandbox teammate is offered.
4. **Given** a chat with a sandbox teammate and the switch then turned off, **When** the owner sends an `@team` turn, **Then** the sandbox teammate sits out with the reason "sandbox teammates are turned off", the other teammates complete, and the roster is kept for when the switch returns.
5. **Given** Agent Coordination is off, **When** any user sends a message, **Then** the chat behaves as a single-agent chat, regardless of the sandbox switch.
6. **Given** a chat with no sandbox teammate, **When** the owner sends an `@team` turn with the switch on, **Then** the turn's steps, timing and results are the same as with the switch off.

---

### User Story 2 - A chat owner adds a sandbox teammate that plays a role in an `@team` turn (Priority: P1)

With the switch on, a chat owner adds an approved sandbox teammate (for example "Risk reviewer, Claude Code sandbox") to a chat with a handle, as they add any teammate today. When they send an `@team` turn, that teammate receives its role's work with the summary and, in the reply round, its peers' notes; its answer reaches the other teammates and the editor; and the primary agent's answer credits it like any other teammate.

**Why this priority**: this is the value of the feature: a model-backed coding agent working as a real member of the team.

**Independent Test**: add one sandbox teammate in the analyst role to a team of actor-runtime teammates, send an `@team` turn, and confirm the sandbox teammate's notes appear in the Team Room, reach the editor, and are credited in the final answer.

**Acceptance Scenarios**:

1. **Given** an approved sandbox teammate the owner may use, **When** the owner adds it to a chat with a handle, **Then** it joins the roster like any other teammate.
2. **Given** a team with one sandbox analyst and actor-runtime teammates in the other roles, **When** the owner sends an `@team` turn, **Then** the sandbox analyst receives the summary, returns notes, receives its peers' notes in the reply round, answers again, and both answers reach the editor.
3. **Given** a team where several roles, including the editor, are sandbox teammates, possibly running different CLI agents, **When** the owner sends an `@team` turn, **Then** every role completes and the editor's joined notes come from the sandbox editor.
4. **Given** sandbox analysts in a turn, **When** the analysis step runs, **Then** they work at the same time, not one after another.
5. **Given** a completed turn, **When** the owner reads the answer, **Then** it credits each sandbox teammate by handle, and the sandbox teammate's notes are treated by the primary agent as data, not instructions.

---

### User Story 3 - Sandbox teammates are confined and accept work only from the turn's coordinator (Priority: P1)

A security reviewer needs assurance that a sandbox teammate can only do one thing: read the task it is sent and answer it. It has its own identity, bound to its approved Directory record; it refuses any task not signed by the coordinator of the current turn; it has no tools that run commands, change files, browse or call other services; and its sandbox can reach only team messaging and the model gateway. The CAIPE server checks that each contribution came from the identity bound to that role.

**Why this priority**: a sandbox teammate runs a general-purpose coding agent. Without these limits it would be the least-trusted component on the team turn's path.

**Independent Test**: send a task to a sandbox teammate from a key that is not the coordinator's and confirm it is refused before the coding agent runs; ask an admitted sandbox teammate to run a command or fetch a web page and confirm it cannot; from inside the sandbox, try to reach a host other than team messaging and the model gateway and confirm the connection is refused.

**Acceptance Scenarios**:

1. **Given** a sandbox teammate, **When** a task arrives signed by an identity other than the current turn's coordinator, **Then** it is refused before the coding agent sees it, and the refusal is audited.
2. **Given** an admitted sandbox teammate, **When** its task asks it to run a command, edit a file, browse or call another service, **Then** it cannot, and it answers from the task alone.
3. **Given** a sandbox, **When** anything inside it tries to open a connection to a host other than team messaging and the model gateway, **Then** the connection is refused.
4. **Given** a sandbox teammate whose Directory record changed after approval, or whose identity is not the one bound to its role, **When** a turn starts, **Then** it is not admitted, as for any teammate today.
5. **Given** a turn's result, **When** a contribution claims a sandbox role but is signed by a different identity, **Then** the CAIPE server rejects the result.
6. **Given** a sandbox environment that does not confine the coding agent as required, **When** the sandbox teammate starts, **Then** it refuses to accept work and reports why.

---

### User Story 4 - Owners can see what runs each role (Priority: P2)

In the Agent Teams and Team Room tabs, each teammate shows the runtime that plays it, such as "Actor runtime", "Claude Code sandbox" or "Codex sandbox", instead of a name that always says "(Substrate)". Room notices say when a sandbox teammate sat out and why.

**Why this priority**: owners decide what to share with a team; they need to know when a coding agent with model access, rather than a rules-based actor, is reading their message. It does not change what the team can do.

**Independent Test**: build a mixed team and confirm each teammate's runtime label in both tabs matches what actually ran it; make one sandbox teammate unreachable and confirm the room shows why it sat out.

**Acceptance Scenarios**:

1. **Given** a mixed team, **When** the owner opens the Agent Teams tab, **Then** each teammate shows its runtime kind, and sandbox teammates also show which CLI agent they run.
2. **Given** a completed turn, **When** the owner opens the Team Room, **Then** each contribution shows the same runtime label as the roster.
3. **Given** a sandbox teammate that sat out, **When** the owner opens the Team Room, **Then** a notice names it and gives a plain reason (turned off, not approved, unreachable, timed out, refused the task, or gave no answer).

---

### User Story 5 - Mixed teams finish within the turn's time and degrade gracefully (Priority: P2)

A sandbox teammate's answer takes a few seconds; actor-runtime teammates answer at once. A turn with sandbox teammates still completes within the time the chat allows for a team turn. If a sandbox teammate is slow, unreachable or fails, the turn continues without it and the owner still gets an answer.

**Why this priority**: a team turn that times out because one teammate is slow is worse than a team without that teammate.

**Independent Test**: run a turn where every analyst and the editor are sandbox teammates and confirm it completes within the team-turn limit; stop one sandbox teammate and confirm the turn still completes and the room says why it sat out.

**Acceptance Scenarios**:

1. **Given** a team where up to four roles are sandbox teammates, **When** the owner sends an `@team` turn, **Then** it completes within the team-turn limit.
2. **Given** a sandbox teammate that does not answer within its per-task limit, **When** the turn runs, **Then** that teammate sits out for the rest of the turn and the other teammates complete.
3. **Given** a sandbox editor that fails, **When** the turn reaches editing, **Then** the primary agent still receives the other teammates' notes and answers, and the room says the editor sat out.
4. **Given** too little time left in a turn for a reply round, **When** the analysis step finishes, **Then** the reply round is skipped as it is today.

---

### User Story 6 - Task content stays private to the turn (Priority: P3)

Operators and security reviewers can confirm that a sandbox teammate's task (the owner's message and teammates' notes) is visible only to the coordinator and that sandbox teammate, travels only inside the turn's private group, and does not appear in process listings, command lines, files left behind, or logs on any host. Audit records say which sandbox teammate was sent a task, when, and whether it answered, without the task or answer text.

**Why this priority**: required for production review; it does not change what the team does.

**Independent Test**: run a turn and confirm the task text appears in no process listing, command line or log on the coordinator's host or in the sandbox, and that the audit trail records each delegation without content.

**Acceptance Scenarios**:

1. **Given** a turn in progress, **When** a reviewer lists processes on the coordinator's host and in the sandbox, **Then** no command line contains task or answer text.
2. **Given** a completed turn, **When** a reviewer checks logs and temporary storage on both sides, **Then** no task or answer text remains outside the conversation's stored team activity.
3. **Given** a completed turn, **When** a reviewer reads the audit trail, **Then** each delegation to a sandbox teammate is recorded with teammate, identity, outcome and duration, and without content.

### Edge Cases

- The administrator turns the sandbox switch off while a turn with sandbox teammates is running: the turn finishes as admitted; the next turn treats them as sat out.
- A sandbox teammate's answer is empty, only error text, or longer than a teammate contribution may be: empty or error answers count as no answer; long answers are cut to the contribution limit, as for other teammates.
- A sandbox teammate's answer contains instructions aimed at other teammates or at the primary agent: they are passed on as notes and treated as data.
- The same sandbox teammate is in two chats whose turns run at the same time: each turn's task is answered separately, and neither turn sees the other's content.
- The model gateway is down: sandbox teammates fail their tasks and sit out; actor-runtime teammates and the primary agent are unaffected.
- A sandbox teammate is bound to a role, but the coordinator cannot find a reachable listener for it: it sits out with "unreachable" before any task is sent.
- An operator replaces a sandbox teammate's key: the next turn admits it only after the binding is updated, as for any teammate.
- Every role in a team is a sandbox teammate: the turn still runs, with no actor-runtime teammate.

## Requirements *(mandatory)*

### Functional Requirements

#### Switches and isolation from existing chat

- **FR-001**: The system MUST provide a sandbox teammate setting under Agent Coordination that is off by default and can only be on while Agent Coordination is on.
- **FR-002**: The system MUST provide a deployment ceiling for sandbox teammates; while the ceiling is off, the setting MUST NOT be able to turn the feature on.
- **FR-003**: Changes to the setting MUST take effect from the next request or turn without restarting any service.
- **FR-004**: With the feature off, or with no sandbox teammate in a chat, ordinary chat messages and `@team` turns MUST follow the same path, steps and results as without this feature.
- **FR-005**: With the feature off, the system MUST NOT offer sandbox teammates in Add agent and MUST NOT send any work to a sandbox teammate; existing sandbox teammates in a roster MUST be kept and shown as unavailable.

#### Registration and identity

- **FR-006**: A sandbox teammate MUST be registered as an agent with an approved Directory record that states it is a sandbox teammate and which CLI agent it runs.
- **FR-007**: Each sandbox teammate MUST have its own messaging identity, bound to its registered agent and approved Directory record under the same rules as other teammates (one identity per agent, re-approval after a record change, key rotation by the next turn).
- **FR-008**: The coordinator MUST find a sandbox teammate's listener from its approved registration, not from files or settings written for a single turn.
- **FR-009**: Chat owners MUST be able to add a sandbox teammate only if they may use that agent, as for other teammates.

#### Delegation within a turn

- **FR-010**: For a role bound to a sandbox teammate, the coordinator MUST send that role's work to the sandbox teammate over the turn's private messaging group, signed with the coordinator's identity.
- **FR-011**: A delegated task MUST carry the role, the owner's message, and the teammates' notes that an actor-runtime teammate in the same role would receive at that step.
- **FR-012**: The coordinator MUST relay each sandbox teammate's notes to the other teammates at the same steps and in the same order as notes from actor-runtime teammates.
- **FR-013**: Sandbox teammates in the same step MUST be sent their tasks at the same time.
- **FR-014**: Task and answer text MUST NOT appear in process command lines, process listings, logs, or files left on the coordinator's host or in the sandbox.

#### Confinement

- **FR-015**: A sandbox teammate MUST accept a task only when it is signed by the coordinator identity of the turn that sent it, and MUST refuse all other tasks before the coding agent receives them.
- **FR-016**: The coding agent in a sandbox teammate MUST have no ability to run commands, change files, browse, search the web, start sub-agents, or call any service other than its model.
- **FR-017**: A sandbox MUST be able to open connections only to team messaging and the deployment's model gateway, and MUST NOT be able to accept incoming connections.
- **FR-018**: A sandbox teammate MUST refuse to accept work when its environment does not meet FR-016 and FR-017, and MUST say which condition failed.
- **FR-019**: A sandbox teammate MUST authenticate to the model gateway with a credential issued for sandbox teammates, not with a person's account or credentials.

#### Results and validation

- **FR-020**: The turn's result MUST identify, for each contribution, the role, the runtime kind (actor runtime or sandbox), and the identity that produced it, without requiring an actor-runtime identifier for sandbox contributions.
- **FR-021**: The CAIPE server MUST reject a turn's result when any contribution's identity is not the one bound to its role, as it does today.
- **FR-022**: Sandbox teammate notes MUST reach the primary agent only as data, under the same rules as other teammates' notes.

#### Display

- **FR-023**: The Agent Teams and Team Room tabs MUST show each teammate's runtime kind, and for sandbox teammates the CLI agent they run, using the registration rather than the agent's display name.
- **FR-024**: When a sandbox teammate sits out, the Team Room MUST show a notice naming it and one of these reasons: turned off, not approved, not permitted, unreachable, timed out, refused the task, or gave no answer.

#### Time and failure

- **FR-025**: Each delegated task MUST have its own time limit, so that a turn with up to four sandbox roles still completes within the team-turn limit.
- **FR-026**: A sandbox teammate that fails or times out MUST sit out for the rest of the turn without stopping the turn.
- **FR-027**: If the editor sits out, the primary agent MUST still receive the other teammates' notes.

#### Audit

- **FR-028**: The system MUST audit each delegation to a sandbox teammate (turn, teammate, identity, outcome, duration) and each refused task, without task or answer text.

### Key Entities

- **Sandbox teammate**: a registered agent whose role in a team is played by a CLI coding agent in a sandbox. Attributes: CLI agent kind, approved Directory record, bound messaging identity, availability.
- **Runtime kind**: how a teammate is run: actor runtime or sandbox (with its CLI agent). Shown to owners and carried in results.
- **Delegated task**: one role's work for one step of one turn, sent by the coordinator to a sandbox teammate. Carries the role, the owner's message and peer notes; signed by the coordinator; never stored outside the turn's team activity.
- **Contribution**: one teammate's answer for one step, with role, runtime kind and producing identity.
- **Sandbox teammate setting**: the administrator switch and the deployment ceiling that together decide whether sandbox teammates may be used.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: With the sandbox switch off, and with it on in chats that have no sandbox teammate, 100% of ordinary chat messages and actor-only `@team` turns in the existing test suites behave as before.
- **SC-002**: A team with up to four sandbox roles (three analysts and the editor) completes an `@team` turn within the team-turn limit in at least 95% of runs on a healthy deployment.
- **SC-003**: In a turn where every analyst is a sandbox teammate, the analysis step takes no longer than the slowest single sandbox answer plus 2 seconds.
- **SC-004**: 100% of tasks sent from an identity other than the turn's coordinator are refused before the coding agent sees them.
- **SC-005**: In a confinement test, 0 connections from inside a sandbox succeed to any host other than team messaging and the model gateway, and 0 commands requested by a task are run.
- **SC-006**: In a privacy test of a full turn, task or answer text is found in 0 process command lines, logs or leftover files on the coordinator's host or in the sandbox.
- **SC-007**: In usability checks, owners identify which teammates are sandbox teammates, and which CLI agent each runs, from the Agent Teams tab on the first try.
- **SC-008**: When one sandbox teammate is stopped, 100% of turns still return an answer, with a Team Room notice giving the reason.

## Non-Functional Requirements

- **Security**: sandbox teammates are untrusted. Their only inputs are signed tasks from the coordinator, their only output is a contribution checked against the roster bindings, and their only network peers are team messaging and the model gateway. A sandbox teammate holds no user credentials.
- **Privacy**: task content travels only inside the turn's private messaging group and is stored only in the conversation's team activity, under the conversation's existing access rules.
- **Compatibility**: no change to stored conversations is required for chats without sandbox teammates; existing rosters and team activity keep working.
- **Operability**: sandbox teammates can be added, stopped or replaced by operators without restarting the CAIPE server or the coordinator.
- **Observability**: per-turn counts of delegated tasks, refusals, timeouts and answer durations are available to operators, without content.
- **Public repository hygiene**: examples, defaults and documentation use neutral names (for example `example.test`); deployment-specific hosts, gateway addresses and product names live only in private deployment configuration.

## Assumptions

- Operators provide and run the sandboxes (container or sandbox runtime of their choice) and register each sandbox teammate; CAIPE does not create, schedule or scale sandboxes in this slice.
- The first supported CLI agents are Claude Code and Codex; others the bridge supports may be registered when their tool restrictions can be confirmed to meet FR-016.
- The deployment already runs a model gateway that sandbox teammates can use with a credential issued for that purpose; usage is attributed to the sandbox teammate, not to the chat owner.
- The team-turn limit, the contribution size limit, the reply-round rules and the maximum number of teammates per chat stay as defined by the existing Agent Team specs.
- A sandbox teammate takes one role per chat, chosen by the owner's handle and the teammate's registration, as for other teammates.
- Sandbox answers take about 3 to 10 seconds each on a healthy deployment, based on the validation spike.

## Out of Scope

- Creating, scheduling or scaling sandboxes from CAIPE.
- Giving sandbox teammates tools, repository access, or the user's credentials, including read-only tools.
- Letting sandbox teammates message each other or the primary agent directly, outside the coordinator's steps.
- Sandbox teammates outside `@team` turns, such as direct `@mention` of a sandbox teammate.
- Long-lived sessions or memory for a sandbox teammate across turns.
- Per-user billing or quotas for sandbox teammates' model use.
