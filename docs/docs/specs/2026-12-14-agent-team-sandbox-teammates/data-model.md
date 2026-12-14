# Data Model: Agent Team Sandbox Teammates

## Sandbox teammate setting

| Field | Where | Rule |
|---|---|---|
| `AGENT_TEAM_SANDBOX_ENABLED` | deployment env | Ceiling. Anything but `"false"` allows the switch. |
| `agent_coordination.sandbox` | `platform_config` (MongoDB) | Must be `true`; missing means off. Effective only while `agent_coordination.enabled` is on. |

## Identity binding (extended)

`CAIPE_SLIM_TEAM_IDENTITIES`: agent id → binding.

| Field | Type | Rule |
|---|---|---|
| `did` | `did:key` (Ed25519) | Unchanged. Unique across bindings. |
| `cid` | string | Unchanged. Must equal the approved Directory record. |
| `sandbox.tool` | `claude-code` \| `codex` | Optional. Present means the role is played by a sandbox. |
| `sandbox.listener` | `^[a-z0-9-]{1,64}$` | The name the sandbox registered on the messaging node. |

## Runtime kind

`actor` \| `claude-code` \| `codex`. Derived from the binding: `actor` for a SLIM teammate without `sandbox`. It is shown in the Agent Teams tab and Team Room, and stored on contributions and live teammates.

## Team worker member (extended)

`{role, actor_key, agent_id, did, sandbox?: {tool, listener}}`. A sandbox member has no key on the worker.

## Sit-out reasons (added)

| Code | Set by | Meaning |
|---|---|---|
| `DENY_SANDBOX_DISABLED` | BFF admission | Switch or ceiling off |
| `SANDBOX_TIMED_OUT` | worker | No answer within 30 s |
| `SANDBOX_FAILED` | worker | Unreachable, or refused the task |
| `SANDBOX_NO_ANSWER` | worker | Empty or error answer |

## Stored activity (optional fields)

- `slim_progress.teammates[].runtime`
- `activity.contributions[].runtime`

Both are absent on documents written before this feature; readers treat a missing value as unknown and show no label.
