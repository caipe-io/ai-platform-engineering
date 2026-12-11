# Data Model: Agent Team Identity and Admission

## Where each entity lives

| Entity | Store | Owner |
|---|---|---|
| Agent identity (private key) | Kubernetes Secret / Compose secret file, mounted **only** into the team worker | Deployment |
| Identity binding (public) | Deployment config `CAIPE_SLIM_TEAM_IDENTITIES`, read by the BFF | Deployment |
| Conversation participation | OpenFGA tuple `agent:<agentId> participant conversation:<chatId>` and `conversations.coordination_agents` | BFF |
| Team group | Worker memory for the life of a turn; group key in `chat_coordination_admissions` | Worker / BFF |
| Admission decision | Audit event `agent_team_admission`; refused list on the SLIM snapshot and activity | BFF |
| Messaging node | Helm / Compose service `slim-node` | Deployment |

The BFF never holds a private key. The worker never decides authorization.

## Agent identity

- **Key file**: `<keysDir>/<agentId>.key` holds the base64 of a 32-byte Ed25519 seed (AgentBridge `POLIS_AGENT_KEY` format).
  - `agentId` matches `^a2a-remote-[a-z0-9-]+$`.
  - The coordinator's own key is `<keysDir>/coordinator.key`.
- **DID**: `did:key:z<base58btc(0xed 0x01 ‖ public key)>`. It is derived from the key file, never stored separately in the worker.
- **Rotation**: replace the key file and the matching binding together. Kubernetes projects Secret updates without a restart, and the worker reads keys per turn.

## Identity binding

`CAIPE_SLIM_TEAM_IDENTITIES` is a JSON object keyed by chat agent id:

```json
{
  "a2a-remote-example-risk": {
    "did": "did:key:z6MkExample...",
    "cid": "baeareiexample..."
  }
}
```

Validation (config load fails closed; every team turn is refused with `TEAM_IDENTITY_CONFIG_INVALID`):

| Rule | Spec |
|---|---|
| `did` matches `^did:key:z6Mk[1-9A-HJ-NP-Za-km-z]{44}$` (Ed25519) | FR-001 |
| No `did` appears twice | FR-003 |
| `cid` matches the Directory CID pattern | FR-003 |
| Key is a known chat agent id shape | FR-003 |

## Conversation participation (OpenFGA)

```fga
type conversation
  relations
    ...
    define participant: [agent]
```

- Written when a teammate joins (`POST /api/chat/conversations/{id}/agents`).
- Deleted when a teammate is removed (`DELETE /api/chat/conversations/{id}/agents/{agentId}`).
- Backfilled for existing `coordination_agents` by migration `agent_team_participants_v1`.
- `participant` grants nothing by itself. It is checked only at team admission.

## Admission decision

| Field | Values |
|---|---|
| `outcome` | `allow` / `deny` |
| `reason_code` | `OK`, `DENY_NOT_PERMITTED`, `DENY_NOT_PARTICIPANT`, `DENY_NOT_APPROVED`, `DENY_NO_IDENTITY`, `DENY_RECORD_CHANGED`, `DENY_PDP_UNAVAILABLE` |
| `resource_ref` | `agent:<agentId>` |
| `context` | conversation id (`context_id`), turn generation (`correlation_id`), identity DID |

### Reason codes and owner messages

| Reason | Owner sees |
|---|---|
| `DENY_NOT_PERMITTED` | not permitted for you |
| `DENY_NOT_PARTICIPANT` | not in this chat |
| `DENY_NOT_APPROVED` (also a disabled agent) | not available |
| `DENY_NO_IDENTITY` | identity not recognised |
| `DENY_RECORD_CHANGED` | record changed, needs approval |
| `DENY_PDP_UNAVAILABLE` | the whole turn fails as retryable (fail closed) |

## State: one teammate in one turn

```mermaid
stateDiagram-v2
    [*] --> Checking: turn admitted
    Checking --> Refused: any check fails
    Checking --> Admitted: all checks pass
    Admitted --> Invited: worker key DID == bound DID
    Admitted --> Refused: key missing or DID mismatch
    Invited --> Contributed: verified deliveries
    Contributed --> Withheld: can_use revoked before synthesis
    Contributed --> [*]
    Refused --> [*]
    Withheld --> [*]
```
