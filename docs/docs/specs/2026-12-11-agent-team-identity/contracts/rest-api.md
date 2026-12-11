# Contract: BFF REST and configuration changes

## `POST /api/chat/conversations/{id}/agents` (changed)

- After the conditional `$push`, writes `agent:<agentId> participant conversation:<id>`.
- If the tuple write fails, the `$push` is rolled back (`$pull`) and the route returns 503 `PARTICIPANT_WRITE_FAILED`.

## `DELETE /api/chat/conversations/{id}/agents/{agentId}` (new)

| Status | Meaning |
|---|---|
| 204 | Removed from `coordination_agents` and the participant tuple deleted (idempotent) |
| 401 | Not signed in |
| 403 | Caller cannot manage this chat (same rule as `POST`) |
| 404 | Chat not found |
| 409 | A team or participant turn is running for this chat |

## Team turn (`prepareSlimTeamTurn`, changed)

- Per teammate, in parallel: `can_use`, `participant`, enabled + Directory approval, binding present, binding CID equals the approval CID.
- Refused teammates are dropped from the roster. If none remain, the route returns 403 `TEAM_NO_ADMITTED_TEAMMATES` with the per-teammate reasons.
- Any `DENY_PDP_UNAVAILABLE` fails the whole turn with 503 (fail closed).
- The primary agent's context lists refused teammates as `@handle: <owner message>`.

## Configuration

| Variable | Where | Purpose |
|---|---|---|
| `CAIPE_SLIM_TEAM_IDENTITIES` | BFF | Public identity bindings (see data-model) |
| `SLIM_ENDPOINT` | worker | Shared node, e.g. `https://slim-node:46357` |
| `SLIM_TLS_CA` | worker | CA bundle for the node's server certificate |
| `CAIPE_SLIM_TEAM_KEYS_DIR` | worker | Mounted identity key files |
| `CAIPE_SLIM_TEAM_TOKEN_URL` | worker | Keycloak token endpoint |
| `CAIPE_SLIM_TEAM_CLIENT_ID` / `_SECRET_FILE` | worker | Keycloak client-credentials for the node |

## Audit event `agent_team_admission`

```json
{"type": "agent_team_admission", "outcome": "deny", "reason_code": "DENY_NOT_PARTICIPANT",
 "subject_hash": "...", "resource_ref": "agent:a2a-remote-example-risk",
 "context_id": "<chatId>", "correlation_id": "<turn generation>", "identity": "did:key:z6Mk...",
 "component": "caipe-ui", "source": "agent_team"}
```

- It contains no prompt, contribution or key material.
- It is added to the audit service `standard` preset.
