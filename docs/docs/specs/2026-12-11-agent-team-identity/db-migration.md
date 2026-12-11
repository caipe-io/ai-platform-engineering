# Migration: Agent Team Identity and Admission

| Store | Change | Required |
|---|---|---|
| OpenFGA model | `conversation.participant: [agent]` | Yes — automatic: the init job posts the chart model on install/upgrade |
| OpenFGA tuples | Backfill `participant` for existing teammates | Yes, before enabling identity-enforced team turns |
| MongoDB | None (refused list is a new optional field on existing SLIM snapshot/activity docs) | No |

## Backfill `agent-team-participants-v1`

- **Kind**: explicit registry migration, idempotent, dry-run plan first (`/api/admin/rebac/migrations/agent-team-participants-v1/plan`).
- **Reads**: `conversations` with `deleted_at: null` and a non-empty `coordination_agents`, in batches of 500.
- **Writes**: `agent:<agent_id> participant conversation:<_id>` through `writeOpenFgaTupleDiff` (existing tuples skipped); provenance rows in `rebac_relationships` with `source_type: "migration"`.
- **Rollback**: delete tuples whose provenance `source_id` is `agent-team-participants-v1`.
- **Before the backfill runs**: existing teammates are refused with `DENY_NOT_PARTICIPANT`, which fails closed and is visible to the owner.
