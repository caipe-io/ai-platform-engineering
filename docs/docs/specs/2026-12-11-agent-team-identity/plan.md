# Implementation Plan: Agent Team Identity and Admission

**Branch**: `prebuild/feat/agent-team-identity` (stacked on `prebuild/feat/agent-team-slim-coordination`, PR #3573) | **Date**: 2026-12-11 | **Spec**: [spec.md](./spec.md)

## Summary

- Give each SLIM teammate a stable Ed25519 `did:key`:
  - the private key is mounted only into the team worker;
  - the public binding (agent → DID → Directory CID) is deployment config read by the BFF.
- Move team turns from a per-turn embedded node to one shared SLIM node with TLS and Keycloak-JWT transport auth.
- The BFF admits each teammate through the existing OpenFGA adapters and drops refused teammates with reason codes.
  - New relation: `conversation.participant: [agent]`.
  - The worker, as moderator, limits the group to the coordinator plus admitted DIDs (`SLIM_MEMBER_DIDS`) and checks each key matches its binding before that member joins.
- Audit every decision. Ship Helm, Compose, the Keycloak client, worker image and CI.

```mermaid
flowchart LR
    owner([Chat owner]) -->|@team| bff[CAIPE BFF<br/>admission]
    bff -->|can_use, participant| fga[(OpenFGA)]
    bff -->|approved CID| dir[(Directory)]
    bff -->|admitted roster + DIDs<br/>unix socket| worker[Team worker<br/>moderator]
    keys[[Identity keys<br/>Secret]] --> worker
    worker -->|client credentials| kc[Keycloak]
    worker -->|TLS + JWT<br/>DID allowlist| node[Shared SLIM node]
    node -->|JWKS| kc
    worker -->|roles| broker[Actor broker → Substrate]
    bff -->|agent_team_admission| audit[(Audit service)]
```

## Technical Context

- **Language/Version**: TypeScript (Next.js 16 BFF), Python 3.14 (team worker), Helm 3, Compose 2.24+
- **Primary Dependencies**:
  - existing CAS / `rbac/openfga.ts` adapters;
  - AgentBridge CLI (pinned release with checksum);
  - SLIM data-plane image (pinned);
  - `cryptography` for DID derivation in the worker.
- **Storage**:
  - OpenFGA: new relation plus backfill.
  - MongoDB: no schema change (`coordination_agents` already exists; refused list added to the existing SLIM snapshot/activity docs).
- **Testing**:
  - Jest for BFF admission, routes, config and the manifest guard;
  - pytest for worker identity, token and DID;
  - `helm template` + chart tests; `docker compose config`.
- **Target Platform**: Kubernetes (umbrella chart) and Docker Compose
- **Performance Goals**: six-teammate admission plus group setup ≤ 3 s p95 (SC-005). Admission checks run in parallel; there is no per-turn node start.
- **Constraints**:
  - Fail closed.
  - No secrets in argv or logs.
  - The BFF never reads private keys.
  - Opt-in only; the default Compose profiles are unchanged.

## Constitution Check

| Principle | Result |
|---|---|
| I Worse is better / II YAGNI | ✅ Bindings are deployment config, not a new admin API, Mongo collection or OpenFGA type. No control plane, no credentials. |
| III Rule of three | ✅ Reuses `requireAgentUsePermission`, `checkOpenFgaTuple`, `writeOpenFgaTuples`, the migration registry and audit backend. |
| IV Composition | ✅ Admission is a pure function over injected checkers; the worker identity loader is injected for tests. |
| V Specs first | ✅ This plan follows `spec.md`. |
| VI CI gates | ✅ Lint and tests per PR, chart render tests, pinned-deps check on the new pyproject. |
| VII Security by default | ✅ Fail closed; secrets via mounts; JWKS-verified node; defence in depth (BFF binding check, then worker key→DID check, then node token, then DID allowlist). |

No violations; Complexity Tracking is empty.

## Project Structure

```text
deploy/openfga/model.fga                                   # + conversation.participant
charts/ai-platform-engineering/charts/openfga/authorization-model.json
ui/src/lib/coordination/
├── team-identities.server.ts                              # NEW binding config + validation
├── team-admission.server.ts                               # NEW per-teammate admission
├── slim-team.server.ts                                    # uses admission, v2 worker contract
└── __tests__/{team-identities,team-admission,slim-team}.test.ts
ui/src/lib/rbac/
├── conversation-participants.ts                           # NEW write/delete/check participant
├── migrations/agent-team-participants.ts                  # NEW backfill
└── types.ts                                               # + agent_team_admission audit type
ui/src/app/api/chat/conversations/[id]/agents/
├── route.ts                                               # POST writes participant
└── [agentId]/route.ts                                     # NEW DELETE
ai_platform_engineering/audit_service/verbosity.py         # standard preset + new type
deploy/agentbridge-slim/
├── team_worker.py                                         # shared node, stable keys, refused frames
├── identity.py                                            # NEW key → did:key, key loading
├── node_token.py                                          # NEW Keycloak client-credentials cache
├── provision_identity.py                                  # NEW operator CLI: new key + DID
├── pyproject.toml, uv.lock, Dockerfile, README.md         # NEW pinned build
└── tests/
charts/ai-platform-engineering/
├── templates/slim-node.yaml, slim-node-network.yaml       # NEW
├── templates/_slim.tpl                                    # NEW helpers
└── charts/caipe-ui/templates/deployment.yaml              # + extraContainers/extraVolumes
charts/.../keycloak/scripts/init-token-exchange.sh         # + caipe-slim-team client + audience
deploy/agentbridge-slim/compose.slim-team.yaml             # NEW opt-in overlay
.github/workflows/{ci,prebuild}-agentbridge-slim.yml       # NEW image build
```

## Key design decisions

1. **Binding as deployment config** (R6). Approvals (`AGNTCY_DIRECTORY_APPROVALS`) are already deployment-owned; bindings sit next to them, and a mismatch between the two is `DENY_RECORD_CHANGED`. Rotation means updating the key Secret and the binding in one release.
2. **Admission in the BFF** (R5). `team-admission.server.ts` returns `{admitted[], refused[]}`. A PDP error short-circuits to a 503.
3. **Participant checks with `checkOpenFgaTuple`**. CAS subjects are only user or service account, so a raw-tuple check through the approved `rbac/openfga.ts` helper keeps the ESLint boundary.
4. **Worker as a caipe-ui sidecar** (R7). This keeps the Unix-socket contract and needs no BFF→worker network auth. Generic `extraContainers` / `extraVolumes` hooks are added to the caipe-ui chart.
5. **Node token per turn** (R3). The worker caches a client-credentials token until 60 s before expiry and writes it to a tmpfs file passed as `SLIM_AUTH_TOKEN_FILE`. Member processes last at most 22 s, so a long-lived refresh is not needed.
6. **Shared node** (R4, R8). Pinned SLIM image with:
   - a TLS server certificate;
   - JWT auth against the Keycloak JWKS with `aud=caipe-slim-node`;
   - a NetworkPolicy that admits only caipe-ui pods.

## Implementation Phases (one PR each, all stacked)

| PR | Content | Satisfies |
|---|---|---|
| **A · participation** | FGA relation (model + chart JSON + tests), participant write on join, DELETE teammate route, backfill migration | FR-015, FR-017, US3-1 |
| **B · admission** | Binding config + validation, admission with reason codes, partial roster, refused reasons to primary and activity, audit type + preset, v2 worker request | FR-003, FR-004, FR-010–FR-014, FR-016, FR-018, US1, US2, US5 |
| **C · worker identity** | Stable keys, DID check, shared node + token, refused frames, pinned pyproject + Dockerfile + AgentBridge checksum, provisioning CLI | FR-001, FR-002, FR-005–FR-008 |
| **D · deployment** | SLIM node chart + NetworkPolicy, caipe-ui sidecar hooks, Keycloak client, Compose overlay, CI image workflow, docs | FR-007, FR-009, FR-019, FR-020, US4, SC-007 |

Each PR keeps the previous behaviour working:
- A and B fall back cleanly when `CAIPE_SLIM_TEAM_IDENTITIES` is unset (team turns refused with `TEAM_IDENTITY_CONFIG_MISSING`; non-SLIM coordination unaffected).
- C rejects v1 requests, so it ships with or after B.

## Database migrations

- **OpenFGA**: model upload is automatic on upgrade (the init job posts the chart JSON). Then run migration `agent_team_participants_v1` (registry, explicit, idempotent): for each non-deleted conversation, write `participant` for each `coordination_agents[].agent_id`. Rollback deletes `participant` tuples; they grant nothing alone.
- **MongoDB**: no schema change. See [db-migration.md](./db-migration.md).

## Rationale and alternatives

See [research.md](./research.md) (R1–R8).
