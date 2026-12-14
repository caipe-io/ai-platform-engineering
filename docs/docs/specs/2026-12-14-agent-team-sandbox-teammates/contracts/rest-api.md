# Contract: REST changes

## `GET /api/admin/platform-config`

- `agent_coordination` gains `sandbox: boolean`.
- `agent_coordination_deployment` gains `sandbox: boolean` (the ceiling).

## `PATCH /api/admin/platform-config`

- `agent_coordination.sandbox` is accepted as a boolean.
- Setting it `true` while the ceiling is off returns 409, like the other switches.

## `GET /api/chat/conversations/{id}/agents`

- New `runtimes`: agent id → `actor` | `claude-code` | `codex`, for SLIM teammates only.
- New `sandbox_available: boolean`.
- Activity details (`?slim_turn=`): each contribution may carry `runtime`.

## `POST /api/chat/conversations/{id}/agents`

- Adding a sandbox teammate while sandbox teammates are off returns 403: "Sandbox teammates are turned off by the administrator."
