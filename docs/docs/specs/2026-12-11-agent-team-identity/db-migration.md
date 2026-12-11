# Migration: Agent Team Identity and Admission

| Store | Change | Required |
|---|---|---|
| OpenFGA model | `conversation.participant: [agent]` | Yes — automatic: the init job posts the chart model on install/upgrade |
| OpenFGA tuples | Backfill `participant` for existing teammates | Yes, before enabling identity-enforced team turns |
| MongoDB | None (refused list is a new optional field on existing SLIM snapshot/activity docs) | No |

## Backfill `agent_team_participants_v1`

- **Kind**: explicit, optional (`required: false`) 0.6.0 registry migration; schema area `conversation_participants` v1 → v2.
- **Plan first**: `/api/admin/rebac/migrations/agent_team_participants_v1/plan` shows counts and sample tuples.
- **Reads**: `conversations` with `deleted_at: null` and at least one `coordination_agents` entry.
- **Writes**: `agent:<agent_id> participant conversation:<_id>` through `writeOpenFgaTuples` (existing tuples skipped, so re-runs are safe).
- **Skips**: chats whose ids fall outside the tuple grammar, reported as plan warnings.
- **Fails**: when OpenFGA is not configured; the schema version is not advanced.
- **Rollback**: delete `participant` tuples on `conversation:*`. They grant nothing by themselves.
- **Before it runs**: existing teammates are refused with `DENY_NOT_PARTICIPANT` — fail closed, visible to the owner.
