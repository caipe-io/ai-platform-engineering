# Tasks: Agent Team Sandbox Teammates

**Input**: [plan.md](./plan.md), [research.md](./research.md), [data-model.md](./data-model.md), contracts ([REST API](./contracts/rest-api.md), [team worker](./contracts/team-worker.md))

`[P]` = can run in parallel (different files). `[USn]` = user story.

## Phase 1: Foundation (blocks all stories)

- [x] T001 Add `sandbox` to `CoordinationFeatures`, the `AGENT_TEAM_SANDBOX_ENABLED` ceiling and opt-in resolution in `ui/src/lib/coordination/features.server.ts`
- [x] T002 [P] Add optional `sandbox: {tool, listener}` to the binding schema and a `teammateRuntime()` helper in `ui/src/lib/coordination/team-identities.server.ts`
- [x] T003 [P] Add `SlimTeamRuntime` and the new sit-out reasons to `ui/src/lib/chat-coordination.ts`

## Phase 2: US1, admins turn sandbox teammates on without changing existing chat (P1)

- [x] T004 [US1] Accept and validate `agent_coordination.sandbox` in `ui/src/app/api/admin/platform-config/route.ts`
- [x] T005 [US1] Add the "Sandbox teammates" switch in `ui/src/components/settings/sections/CoordinationFeatureSettings.tsx`
- [x] T006 [US1] Refuse sandbox members with `DENY_SANDBOX_DISABLED` while the switch is off, in `ui/src/lib/coordination/slim-team.server.ts`
- [x] T007 [US1] Reject adding a sandbox teammate while off, in `ui/src/app/api/chat/conversations/[id]/agents/route.ts`
- [x] T008 [P] [US1] Tests for features resolution and the settings route

## Phase 3: US2 and US3, delegation and confinement (P1)

- [x] T009 [US2] Worker: `sandbox` on `Member`; no key for sandbox members; only the bound DID may answer; `delegate_sandbox()` run as the coordinator in `deploy/agentbridge-slim/team_worker.py`
- [x] T010 [US2] Worker: sandbox recipients get peers' notes inside their task; the coordinator relays sandbox notes to actor teammates
- [x] T011 [US2] Worker: result `actors[]` sandbox entries `{role, runtime: "sandbox"}`
- [x] T012 [US2] BFF: send `sandbox` in members; accept the actor/sandbox result union; validate the shape per role in `slim-team.server.ts`
- [x] T013 [P] [US2] pytest: delegation, relay, result shape in `deploy/agentbridge-slim/tests/test_team_worker.py`
- [x] T014 [P] [US2] Jest: sandbox member turn, wrong result shape rejected, in `ui/src/lib/coordination/__tests__/slim-team.test.ts`
- [x] T015 [P] [US3] Sandbox reference in `deploy/agentbridge-slim/sandbox/`: start script with tool denial and confinement self-check, Landlock launcher, firewall, Codex config template, README

## Phase 4: US5, time and failure (P2)

- [x] T016 [US5] Worker: 30 s per-task limit; `SANDBOX_TIMED_OUT`, `SANDBOX_FAILED` or `SANDBOX_NO_ANSWER` sit-outs mid-turn (any round removes the teammate); a failed editor still returns the others
- [x] T017 [US5] BFF: accept mid-turn refusal frames for sandbox roles only; map the new reasons to owner messages
- [x] T018 [P] [US5] Tests for sit-outs on both sides

## Phase 5: US4, runtime labels (P2)

- [x] T019 [US4] Agents API returns `runtimes` and `sandbox_available`; live teammates and stored contributions carry `runtime`
- [x] T020 [US4] Show runtime labels in `DynamicAgentContext.tsx` and the Team Room; add room reason texts
- [x] T021 [P] [US4] room-model tests for labels and new reasons

## Phase 6: US6, privacy and audit (P3)

- [x] T022 [US6] BFF audit event `agent_team_sandbox_task` per sandbox teammate per turn; worker log line per delegation without content
- [x] T023 [P] [US6] Test that no task text reaches audit (worker logs carry role, DID, outcome and duration only)

## Phase 7: Polish

- [x] T024 Update `deploy/agentbridge-slim/README.md` and `docs/docs/ui/chat-workspace.md`
- [x] T025 Run ruff, pytest, eslint, Jest for touched areas

## Not done in this slice

- FR-014 process-listing clause: blocked on a stdin or file option for `agentbridge delegate` (research R4).
- Sandbox reference scripts are not covered by automated tests; they need a Linux host with Landlock ABI 4.
