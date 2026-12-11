# Feature Specification: Agent Team Identity and Admission

**Feature Branch**: `prebuild/feat/agent-team-identity`

**Created**: 2026-12-11

**Status**: Draft

**Builds on**: Agent Team SLIM coordination (draft PR #3573)

**Input**: "Give Agent Team teammates a stable identity bound to their CAIPE registration, run team messaging on a shared authenticated node, admit a teammate to a team turn only after authorization checks, make revocation reach team messaging, and deploy it for production."

## Overview

- **Problem**: a SLIM team turn today starts a throwaway messaging node inside the team worker. Every role gets an identity derived from a random seed for that turn, and all members share one client certificate. Nothing ties a teammate's messaging identity to its registered agent, to the Directory record that was approved for it, or to the chat owner it works for. Revoking a user's access to an agent does not reach team messaging, and nothing records who was admitted or why.
- **Goal**: every teammate has one stable messaging identity, bound to its registered agent and its approved Directory record. Team messaging runs on a shared node that accepts only authenticated platform connections. The team coordinator admits a teammate into a turn only after the authorization service confirms the chat owner may use that agent and the agent belongs to the conversation. Revocation and key rotation take effect by the next turn, and every admission decision is audited.
- **Shape of the slice**: the team worker still speaks on the messaging network on behalf of each teammate, now with that teammate's own stable identity. Teammates connecting to the network themselves is a later slice; the shared node is deployed so that slice needs no new infrastructure.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Teammates have a stable identity bound to their registration (Priority: P1)

A platform admin registers a teammate agent and approves its Directory record. The platform issues the agent one messaging identity and records which registered agent and which approved Directory record it belongs to. Every team turn that includes this teammate uses that same identity, so other members and auditors can recognise it across turns.

**Why this priority**: every other guarantee (admission, revocation, audit) depends on knowing which agent a messaging identity belongs to.

**Independent Test**: register a teammate, run two team turns, and confirm both turns used the same identity and that the identity resolves to the registered agent and its approved record.

**Acceptance Scenarios**:

1. **Given** a registered teammate with an approved Directory record, **When** an admin provisions its identity, **Then** the identity is stored outside source control and a binding names the agent, its identity and the approved record.
2. **Given** a provisioned teammate, **When** it takes part in two separate team turns, **Then** both turns present the same identity.
3. **Given** a teammate whose approved Directory record has been replaced, **When** a team turn includes it, **Then** it is not admitted until an admin approves the new record and the binding is updated.
4. **Given** two agents, **When** an admin tries to bind the same identity to both, **Then** the second binding is rejected.

---

### User Story 2 - Only authorized teammates are admitted to a team turn (Priority: P1)

A chat owner sends a team request. Before any teammate receives work, the coordinator checks, for each teammate, that the chat owner may use that agent and that the agent is a participant of this conversation, and that the identity presented is the one bound to that agent. Teammates that fail are not admitted, and the chat owner sees which teammate was left out and why, in plain terms.

**Why this priority**: this is the authorization boundary for team messaging; without it a valid identity alone would be enough to receive another user's work.

**Independent Test**: run a team turn where one teammate lacks the owner's use permission; confirm that teammate receives no work, the others complete, and the owner sees a clear reason.

**Acceptance Scenarios**:

1. **Given** a conversation with six participating teammates the owner may use, **When** the owner sends a team request, **Then** all six are admitted and the turn completes.
2. **Given** a teammate the owner may not use, **When** the owner sends a team request, **Then** that teammate receives no work and the owner is told it was not permitted.
3. **Given** an agent that is not a participant of the conversation, **When** it presents a valid identity, **Then** it is not admitted.
4. **Given** a teammate presenting an identity other than the one bound to it, **When** admission runs, **Then** it is refused.
5. **Given** the authorization service is unreachable, **When** a team turn starts, **Then** no teammate is admitted and the turn fails with a retryable message.

---

### User Story 3 - Revocation and key rotation take effect by the next turn (Priority: P2)

An admin removes a teammate from a conversation, revokes a user's use of an agent, disables an agent, or rotates an agent's key. The next team turn reflects the change without restarting any service, and a turn already in flight cannot hand that teammate new work after its results are re-checked.

**Why this priority**: access that cannot be withdrawn is not production-ready, but it builds on Stories 1 and 2.

**Independent Test**: revoke a user's use of one teammate between two turns and confirm the second turn excludes it; rotate a key and confirm the next turn uses the new identity and the old one is refused.

**Acceptance Scenarios**:

1. **Given** a teammate removed from the conversation, **When** the next turn starts, **Then** it is not invited.
2. **Given** a revoked use permission, **When** the next turn starts, **Then** that teammate is not admitted; **and** results it produced in a turn already in flight are withheld from the combined answer.
3. **Given** a rotated key, **When** the next turn starts, **Then** the new identity is admitted and the previous identity is refused.
4. **Given** a disabled agent, **When** any turn starts, **Then** it is not admitted.

---

### User Story 4 - Operators run a shared authenticated messaging node (Priority: P2)

A platform operator installs or upgrades CAIPE and gets one long-running team messaging node for the deployment, with transport encryption and an authentication requirement on every connection. Team turns no longer start their own node. Operators can check the node's health and see its version.

**Why this priority**: the shared node is what makes stable identities and later direct teammate connections possible, and it removes per-turn startup cost.

**Independent Test**: install with the default production values, connect with and without a valid platform token, and confirm only the authenticated connection is accepted; run a team turn and confirm it used the shared node.

**Acceptance Scenarios**:

1. **Given** a fresh install with team messaging enabled, **When** it becomes ready, **Then** the shared node reports healthy and team turns use it.
2. **Given** a connection without a valid platform token, or with a token missing the required claim, **When** it reaches the node, **Then** it is refused.
3. **Given** the node is unavailable, **When** a team turn starts, **Then** the turn fails quickly with a retryable message and no partial results are shown as complete.
4. **Given** two team turns running at once, **When** they exchange messages, **Then** neither turn's members can receive the other turn's messages.

---

### User Story 5 - Security reviewers can audit admission decisions (Priority: P3)

A security reviewer looks up which teammates were admitted to or refused from a team turn, when, under which identity, and why, without seeing any task content.

**Why this priority**: needed for production review and incident response; it does not change behaviour.

**Independent Test**: run one admitted and one refused teammate in a turn and find both decisions with reason codes in the audit trail, with no prompt or result text.

**Acceptance Scenarios**:

1. **Given** a completed team turn, **When** a reviewer queries its audit records, **Then** each teammate has one admission decision with the agent, identity, conversation, turn, outcome and reason code.
2. **Given** any admission record, **When** it is inspected, **Then** it contains no prompt, contribution, result or credential material.

### Edge Cases

- A key is rotated while a turn is running: the running turn finishes with the identity it was admitted with; the next turn uses the new identity.
- A teammate is removed or loses permission mid-turn: the roster for a turn is fixed at admission; results are re-checked before they reach the primary agent and withheld if permission is gone.
- The platform token used to reach the node expires during a long turn: it is renewed before expiry; a turn never continues on a connection whose authentication has lapsed.
- The node restarts mid-turn: the turn fails as a whole and can be retried; no partial delivery is reported as verified.
- An identity's secret is missing or unreadable: that teammate is refused with a provisioning reason; other teammates are unaffected.
- The Directory record for a teammate is no longer readable: the teammate is refused with a Directory reason, matching current Directory search behaviour.
- The same agent appears twice in a roster: rejected before admission, as today.
- Many concurrent teams: admission and group setup stay within the latency budget up to the existing concurrency limit, and excess turns queue or fail with a capacity message rather than degrade silently.

## Requirements *(mandatory)*

### Functional Requirements

**Identity and binding**

- **FR-001**: The platform MUST give each registered teammate agent exactly one active messaging identity, created by an admin action or provisioning job, never derived per turn.
- **FR-002**: Identity secrets MUST be stored only in the deployment's secret store and MUST NOT appear in source, logs, audit records, process arguments or API responses.
- **FR-003**: The platform MUST record a binding of identity → registered agent → approved Directory record, and MUST reject a binding whose identity is already bound to another agent.
- **FR-004**: A teammate whose approved Directory record differs from the record in its binding MUST NOT be admitted until the binding is updated.
- **FR-005**: Admins MUST be able to rotate a teammate's identity; after rotation the previous identity MUST be refused for new turns.

**Shared messaging node**

- **FR-006**: Team turns MUST use a shared, long-running messaging node per deployment instead of starting a node per turn.
- **FR-007**: The node MUST require transport encryption and MUST refuse any connection that lacks a valid platform-issued token carrying the required audience and claim.
- **FR-008**: Each team turn MUST use its own message group; members of one turn's group MUST NOT receive another group's messages.
- **FR-009**: The node MUST expose a health signal and its version to operators.

**Admission**

- **FR-010**: The coordinator MUST invite a teammate into a turn's group only after confirming, for that turn: the chat owner may use the agent; the agent is a participant of the conversation; the agent is enabled; and the identity in use is the one bound to the agent.
- **FR-011**: Admission MUST fail closed: if any check cannot be completed, the teammate is not admitted.
- **FR-012**: A refused teammate MUST receive no work for that turn; admitted teammates MUST still be able to complete the turn when the team plan allows it.
- **FR-013**: The chat owner MUST see, for each refused teammate, a short reason in plain language (not permitted, not in this chat, identity not recognised, record changed, temporarily unavailable).
- **FR-014**: Results MUST be re-checked against the owner's use permission before they reach the primary agent, as today.

**Participation and revocation**

- **FR-015**: Joining a teammate to a conversation MUST record it as a participant of that conversation; removing it MUST remove that record.
- **FR-016**: Revoking use, removing a teammate, disabling an agent or rotating its identity MUST take effect for the next turn without restarting any service.
- **FR-017**: Existing conversations with joined teammates MUST be migrated so their teammates are participants, without changing who can use which agent.

**Audit and operations**

- **FR-018**: Every admission decision MUST produce one audit record with conversation, turn, agent, identity, outcome, reason code and time, and no task content.
- **FR-019**: The deployment MUST ship production defaults for the node, its authentication, secret wiring and health checks, for both Kubernetes and Docker Compose installs, with pinned component versions.
- **FR-020**: Team messaging MUST remain optional: when it is disabled, no node is deployed and team requests fall back to existing non-messaging coordination.

### Key Entities

- **Agent identity**: the stable messaging identity of one registered teammate; has a public identifier, a secret held in the secret store, a status (active, retired) and a creation time.
- **Identity binding**: links an agent identity to one registered agent and the approved Directory record it was bound against; at most one active binding per agent and per identity.
- **Conversation participation**: records that a registered agent takes part in a conversation; created when a teammate joins, removed when it leaves.
- **Team group**: the message group for one team turn; tied to the conversation, the turn and its fixed roster; exists for the life of the turn.
- **Admission decision**: the outcome of admitting one teammate to one turn, with a reason code; written to the audit trail.
- **Messaging node**: the shared deployment service that carries team messages and authenticates every connection.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: In acceptance testing, 100% of teammates that lack permission, are not participants, are disabled, present an unbound identity or have a changed record are refused before receiving any work.
- **SC-002**: 100% of connection attempts to the messaging node without a valid platform token are refused.
- **SC-003**: Revocation, removal, disabling and key rotation each take effect on the first turn started after the change, with no service restart.
- **SC-004**: A teammate keeps the same identity across 100% of its turns until an admin rotates it.
- **SC-005**: Team turn setup (admission plus group creation for six teammates) completes within 3 seconds at the 95th percentile, no slower than today's per-turn node startup.
- **SC-006**: 100% of admission decisions appear in the audit trail within 10 seconds, and 0 audit records contain task content or secrets.
- **SC-007**: A first-time operator can enable team messaging on Kubernetes or Docker Compose with documented values alone and get a healthy node and a successful six-teammate turn.

## Non-Functional Requirements

- **Security**: fail closed on every authorization or identity check; no secrets in logs or process arguments; least privilege for the worker's platform account (it may connect to the node and read only teammate identities, not write grants).
- **Reliability**: a node restart must not leave a turn reporting partial deliveries as verified; turns are retryable after node recovery.
- **Performance**: see SC-005; admission checks for a turn run concurrently.
- **Compatibility**: existing chats, teammates and non-messaging coordination keep working; the migration is idempotent and reversible.
- **Supply chain**: messaging components are pinned to released, checksum-verified versions and reviewed before upgrade, because they are pre-1.0 and ship breaking changes often.

## Assumptions

- The existing identity provider issues platform tokens for service accounts, and the authorization service already models agents, conversations and service accounts.
- In this slice the team worker continues to act on the messaging network for each teammate, using that teammate's own identity; teammates connecting directly is a later slice. The worker therefore can read teammate identity secrets, and this concentration is accepted and documented for this slice.
- Teammates still run the existing fixed role templates; their execution environment does not change.
- One messaging node per deployment is enough for the current concurrency limit; high availability across several nodes is out of scope.
- Directory record approval stays deployment-owned, as today.

## Out of Scope

- Verifiable credentials for users or agents (credential issuance and presentation); to follow behind a feature flag once the identity provider supports them fully.
- Workload identity systems for agents.
- The messaging control plane, multi-node routing and its administration tool.
- Teammates or model-backed actors connecting to the messaging network themselves.
- Teammate tool calls on the user's behalf through the agent gateway with exchanged tokens.
- Long-lived groups that outlive a turn.
- User interface changes beyond the refused-teammate reason in the existing team card and room.
