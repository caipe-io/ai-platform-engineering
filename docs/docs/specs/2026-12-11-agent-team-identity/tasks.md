# Tasks: Agent Team Identity and Admission

**Input**: [plan.md](./plan.md), [spec.md](./spec.md), [data-model.md](./data-model.md), contracts ([REST API](./contracts/rest-api.md), [team worker](./contracts/team-worker.md)), [research.md](./research.md)

**Tests**: requested — every PR ships its own tests.

**PR mapping**: `[A]`–`[D]` is the stacked PR a task lands in (plan.md "Implementation Phases").

## Phase 1: Setup

- [x] T001 Confirm the stack base: `prebuild/feat/agent-team-identity` is on top of `origin/prebuild/feat/agent-team-slim-coordination` and UI + Python test baselines pass (`ui/`: `npx jest src/lib/coordination`; worker: none yet)

## Phase 2: Foundational (blocks every story)

- [x] T002 [A] Add `define participant: [agent]` to `type conversation` in `deploy/openfga/model.fga`
- [x] T003 [A] Mirror the relation in `charts/ai-platform-engineering/charts/openfga/authorization-model.json` (relation + `metadata.relations.participant.directly_related_user_types: [{type: agent}]`)
- [x] T004 [P] [A] Add a model test asserting `conversation#participant` accepts only `agent` in `ui/src/lib/rbac/__tests__/conversation-participants.test.ts`
- [x] T005 [A] Implement `writeConversationParticipant`, `deleteConversationParticipant` and `checkConversationParticipants` over `writeOpenFgaTuples` / `batchCheckOpenFgaTuples` in `ui/src/lib/rbac/conversation-participants.ts` (unit tests in T004's file)

**Checkpoint**: the model and helpers exist; nothing calls them yet.

## Phase 3: US2 — Only authorized teammates are admitted (P1)

**Goal**: per-teammate admission with reasons; refused teammates get no work.
**Independent test**: one teammate without `can_use` is refused; others complete; the owner sees the reason.

### Participation (PR A)

- [x] T006 [US2] [A] Write the participant tuple after the conditional `$push` in `POST` and `$pull` back on failure (503 `PARTICIPANT_WRITE_FAILED`) in `ui/src/app/api/chat/conversations/[id]/agents/route.ts`
- [x] T007 [US2] [A] Route tests for the participant write and rollback in `ui/src/app/api/chat/conversations/[id]/agents/route.test.ts`
- [x] T008 [US2] [A] Backfill migration `agent_team_participants_v1` (explicit, optional, idempotent) in `ui/src/lib/rbac/migrations/agent-team-participants.ts`; register it in `ui/src/lib/rbac/migrations/registry.ts` and classify its schema area in `schema-area-classifications.ts`
- [x] T009 [P] [US2] [A] Migration registration/plan/apply tests in `ui/src/lib/rbac/migrations/__tests__/agent-team-participants.test.ts`

### Admission (PR B)

- [x] T010 [P] [US2] [B] Parse and validate `CAIPE_SLIM_TEAM_IDENTITIES` (did:key Ed25519 shape, unique DIDs, CID shape, agent id shape; fail closed) in `ui/src/lib/coordination/team-identities.server.ts` with tests in `ui/src/lib/coordination/__tests__/team-identities.test.ts`
- [x] T011 [US2] [B] Implement `admitTeammates({auth, chatId, roster, approvals, identities, checks})` returning `{admitted, refused}` with the reason codes from data-model.md; any PDP error throws `TeamAdmissionUnavailableError` — `ui/src/lib/coordination/team-admission.server.ts`
- [x] T012 [US2] [B] Admission tests: all allowed; each deny reason; PDP unavailable fails closed; record changed; checks run in parallel — `ui/src/lib/coordination/__tests__/team-admission.test.ts`
- [x] T013 [US2] [B] Wire admission into `prepareSlimTeamTurn`: drop refused teammates, 403 `TEAM_NO_ADMITTED_TEAMMATES` when none remain, 503 on PDP error, v2 roster `{role, actor_key, agent_id, did}`, accept `refused` frames and verify returned `identities`, list refused teammates in the primary's context — `ui/src/lib/coordination/slim-team.server.ts`, `ui/src/lib/chat-coordination.ts`
- [x] T014 [US2] [B] Update `ui/src/lib/coordination/__tests__/slim-team.test.ts` for the v2 contract, partial rosters, refused frames and identity verification

## Phase 4: US1 — Stable identity bound to registration (P1)

**Goal**: the same DID across turns; keys never leave the worker.
**Independent test**: two turns present the same DID; a mismatched key is refused.

- [x] T015 [P] [US1] [C] `identity.py`: load `<keysDir>/<agentId>.key` (base64, 32 bytes), derive `did:key` (multicodec `0xed01`, base58btc), reject bad files — `deploy/agentbridge-slim/identity.py`
- [x] T016 [P] [US1] [C] Tests with known test vectors, bad files, path traversal in agent ids — `deploy/agentbridge-slim/tests/test_identity.py`
- [x] T017 [US1] [C] Operator CLI `provision_identity.py <agentId>`: writes the key file with mode 0600 and prints the DID and a binding JSON snippet — `deploy/agentbridge-slim/provision_identity.py` (+ test)
- [x] T018 [US1] [C] Worker v2: validate roster, per-member `POLIS_AGENT_KEY` from key files (no seed), coordinator key, DID check against the request, `refused` frames, `identities` in the result — `deploy/agentbridge-slim/team_worker.py`
- [x] T019 [US1] [C] Worker tests with a fake `agentbridge` script (identity mismatch, missing key, all refused, happy path, no key in argv) — `deploy/agentbridge-slim/tests/test_team_worker.py`

## Phase 5: US4 — Shared authenticated messaging node (P2)

**Goal**: one node per deployment; unauthenticated connections refused.
**Independent test**: a connection without a token is refused; a team turn uses the shared node.

- [x] T020 [P] [US4] [C] `node_token.py`: client-credentials fetch with cache until 180 s before expiry, token written to a 0600 tmpfs file, never logged — `deploy/agentbridge-slim/node_token.py` (+ tests)
- [x] T021 [US4] [C] Replace `slim start-node` with the shared `SLIM_ENDPOINT` + `SLIM_TLS_CA` + `SLIM_AUTH_TOKEN_FILE`; fail fast with a retryable error when the node is unreachable — `deploy/agentbridge-slim/team_worker.py`
- [x] T022 [US4] [C] Pinned `pyproject.toml` + `uv.lock`, `Dockerfile` (non-root 65532, AgentBridge release downloaded by version with SHA-256 verification), `README.md` — `deploy/agentbridge-slim/`
- [x] T023 [US4] [D] SLIM node ConfigMap + Deployment (one replica, `Recreate`) + Service + NetworkPolicy (only caipe-ui pods), pinned image digest, TLS Secret, `oidc` auth against the Keycloak issuer with `aud=caipe-slim-node` and `azp` policy — `charts/ai-platform-engineering/templates/slim-node.yaml`, `values.yaml` (`slimTeam:`). No PDB: a single replica PDB would block node drains.
- [x] T024 [US4] [D] Worker and broker sidecars, socket and token volumes, and value checks in `charts/ai-platform-engineering/charts/caipe-ui/templates/_slim-team.tpl` + `deployment.yaml` + values, when `global.slimTeam.enabled` (see research R7)
- [x] T025 [US4] [D] Keycloak `caipe-slim-team` confidential client (client credentials, audience mapper `caipe-slim-node`), secret via chart Secret / ExternalSecret / `secretRef` — `charts/ai-platform-engineering/charts/keycloak/scripts/init-token-exchange.sh`, keycloak chart templates
- [x] T026 [US4] [D] Compose opt-in overlay (profile `slim-team`): `slim-node`, worker, broker, secrets; `.env.example` section — `deploy/agentbridge-slim/compose.slim-team.yaml`
- [x] T027 [P] [US4] [D] CI: `ci-agentbridge-slim.yml` + `prebuild-agentbridge-slim.yml`, and register the image in `prebuild-manual.yml`, `prebuild-image-cleanup.yml`, `security-scan.yml`
- [x] T028 [US4] [D] Chart tests: render with `slimTeam.enabled` on/off and a missing required value fails the render — `.github/workflows/helm-chart-test.yml` (replaces the stale `global.slim` step)

## Phase 6: US3 — Revocation and rotation by the next turn (P2)

**Goal**: removal, revocation, disabling and rotation apply on the next turn.
**Independent test**: revoke between two turns; the second excludes the teammate.

- [x] T029 [US3] [A] `DELETE /api/chat/conversations/[id]/agents/[agentId]` (owner-managed, 409 while a turn runs, idempotent; `$pull` + participant delete) — `ui/src/app/api/chat/conversations/[id]/agents/[agentId]/route.ts` + `route.test.ts`
- [x] T030 [US3] [B] Tests: after removal, revocation, disabling or binding change, the next `prepareSlimTeamTurn` refuses the teammate; the old DID after rotation is refused — `ui/src/lib/coordination/__tests__/team-admission.test.ts`

## Phase 7: US5 — Auditable admission decisions (P3)

- [x] T031 [P] [US5] [B] Add `agent_team_admission` to `AuditEventType`, the audit-events filter and the admin audit tab; emitter `logTeamAdmissionDecision` (hashed subject, no content) in `ui/src/lib/coordination/team-admission.server.ts`
- [x] T032 [US5] [B] Emit one event per teammate from `admitTeammates` (T011) and test the payload has no prompt or key material
- [x] T033 [P] [US5] [B] Add the type to the `standard` preset in `ai_platform_engineering/audit_service/verbosity.py` (and `soc2`) + test in `ai_platform_engineering/audit_service/test_audit_service.py`

## Phase 8: Polish

- [x] T034 [D] Docs: Agent Team identity section in `docs/docs/ui/chat-workspace.md`, operator guide (provision keys, bindings, rotation, Keycloak client) in `deploy/agentbridge-slim/README.md`, update `deploy/openfga/README.md`
- [ ] T035 Run the quality gates for every PR: `npm run lint`, targeted Jest, `uv run ruff check`, `uv run pytest`, `helm lint`/`helm template`, `docker compose config --quiet`
- [x] T036 Update the enforcement manifest notes for `conversation` (participant checked at team admission) in `ui/src/lib/rbac/fga-enforcement-manifest.ts`

## Dependencies

```mermaid
flowchart LR
    F[Phase 2 foundational] --> A[PR A: T006-T009, T029]
    A --> B[PR B: T010-T014, T030-T033]
    B --> C[PR C: T015-T022]
    C --> D[PR D: T023-T028, T034]
```

- US2 admission (PR B) needs participation (PR A).
- Worker v2 (PR C) needs the v2 contract from PR B.
- Deployment (PR D) needs the worker image (PR C).

## Parallel opportunities

- T004 with T005; T010 with T011 setup; T015/T016/T020 together; T027 with T023–T026; T031/T033.

## MVP

PR A, then PR B + PR C together (B changes the worker request to v2, which only the C worker accepts): participation, per-teammate admission with audit, and stable keys. PR D makes it deployable with the shared node.
