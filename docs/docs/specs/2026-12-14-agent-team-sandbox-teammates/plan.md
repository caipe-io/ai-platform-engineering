# Implementation Plan: Agent Team Sandbox Teammates

**Branch**: `prebuild/feat/agent-team-sandbox-teammates` (stacked on `prebuild/feat/agent-team-slim-coordination`) | **Date**: 2026-12-14 | **Spec**: [spec.md](./spec.md)

## Summary

- An identity binding may say a teammate is a **sandbox teammate** (`sandbox: {tool, listener}`).
- With the new admin switch on, the BFF sends sandbox members in the roster.
- The team worker delegates their roles over SLIM as the coordinator, and relays their notes to the others.
- Sandbox failures make that teammate sit out; the turn continues.
- The result carries a sandbox-shaped entry instead of an actor slot.
- The UI shows each teammate's runtime.
- Reference files help operators run a confined sandbox.

```mermaid
flowchart LR
    owner([Chat owner]) -->|@team| bff[CAIPE BFF]
    bff -->|switch + ceiling| cfg[(platform_config)]
    bff -->|roster: actor + sandbox members| worker[Team worker]
    worker -->|invoke| broker[Actor broker]
    worker -->|delegate, signed as coordinator| node[SLIM node]
    node --> sbx[Sandbox teammate<br/>CLI agent, no tools]
    sbx -->|model calls| gw[Model gateway]
    worker -->|result: contributions, sandbox entries, sit-outs| bff
    bff -->|agent_team_sandbox_task| audit[(Audit)]
```

## Technical Context

- **Language/Version**: TypeScript (Next.js BFF and React UI), Python 3.14 (team worker), POSIX sh (sandbox reference)
- **Primary Dependencies**: existing AgentBridge CLI (`delegate`), zod, FastAPI/pydantic; no new packages
- **Storage**: MongoDB `platform_config.agent_coordination.sandbox` (new boolean). Optional `runtime` field on stored team activity contributions and live teammates. No migration.
- **Testing**: Jest (features, identities, slim-team turn, room model, settings route), pytest (worker delegation, sit-outs, result shape)
- **Target Platform**: Kubernetes and Docker Compose; sandboxes run by operators
- **Performance Goals**: a turn with four sandbox roles finishes within 118 s (R7)
- **Constraints**:
  - Off by default.
  - Unchanged behaviour without sandbox members.
  - No task text in logs or files.
  - Process command lines: see R4.

## Constitution Check

| Principle | Result |
|---|---|
| I Worse is better / II YAGNI | ✅ Reuses the identity binding and the worker; no new service, collection or Directory schema. No CAIPE-managed sandboxes. |
| III Rule of three | ✅ Reuses admission, audit backend, refusal reasons, Team Room notices. |
| IV Composition | ✅ Delegation is one worker function behind the existing `run_actor` seam. |
| V Specs first | ✅ Follows `spec.md`. |
| VI CI gates | ✅ Jest, pytest, ruff, eslint. |
| VII Security by default | ⚠️ FR-014's process-listing clause waits on the bridge (R4). Every other control is in place: coordinator-only admission, tool denial, Landlock and firewall reference, DID check on results, no content in logs. |

## Project Structure

```text
docs/docs/specs/2026-12-14-agent-team-sandbox-teammates/
├── spec.md  plan.md  research.md  data-model.md  quickstart.md
├── contracts/team-worker.md  contracts/rest-api.md
└── tasks.md

ui/src/lib/coordination/
├── features.server.ts          # sandbox switch + ceiling
├── team-identities.server.ts   # binding: optional sandbox {tool, listener}
├── team-admission.server.ts    # DENY_SANDBOX_DISABLED, sandbox audit
└── slim-team.server.ts         # sandbox members, result union, sit-outs
ui/src/lib/chat-coordination.ts # runtime + new reasons
ui/src/app/api/admin/platform-config/route.ts
ui/src/app/api/chat/conversations/[id]/agents/route.ts   # runtime per teammate
ui/src/components/settings/sections/CoordinationFeatureSettings.tsx
ui/src/components/dynamic-agents/DynamicAgentContext.tsx # runtime label
ui/src/components/chat/team-room/{room-model.ts,TeamRoom.tsx}

deploy/agentbridge-slim/
├── team_worker.py              # delegate, sit-outs, result shape
├── tests/test_team_worker.py
└── sandbox/                    # operator reference: start, self-check, Landlock, firewall, codex config, README
```

**Structure Decision**: extend the existing BFF team turn and worker in place; the sandbox reference sits beside the worker it talks to.

## Database migrations

N/A: no `db-migration.md`. New fields are optional and absent on old documents. A missing `sandbox` is read as off.

## Complexity Tracking

| Violation | Why Needed | Simpler Alternative Rejected Because |
|---|---|---|
| Prompt in the bridge's argv (R4) | The pinned bridge has no stdin or file input for `delegate` | Encrypting the prompt would need a decrypting wrapper inside every sandbox; an upstream flag is the clean fix |
