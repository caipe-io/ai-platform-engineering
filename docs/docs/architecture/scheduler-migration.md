# Move Scheduler jobs to Autonomous

Autonomous owns recurring, interval, manual, webhook and delayed task execution.
The old scheduler service and cron-runner containers are unnecessary after
cutover. The existing scheduler MCP package remains as a compatibility transport;
in Autonomous mode it calls the authenticated UI API, never the old scheduler.

## Feature comparison and implementation plan

| Scheduler capability | Autonomous before this change | Resolution |
| --- | --- | --- |
| Create/manage jobs through MCP | No task-management MCP surface | Native task, agent-discovery, run-history and restore tools; retain all ten scheduler tool names |
| Five-field cron with IANA timezone | Supported, but APScheduler weekday numbering and combined day-field semantics differ from Unix cron | Preserve an explicit `unix` dialect for imported schedules and newly created UI schedules; retain the dialect of existing Autonomous tasks |
| Minimum recurring interval | Supported | Keep server-side validation, including Unix day-field semantics |
| Pause/resume | API and edit form supported | Add direct row actions |
| Delayed one-off run attached to a recurring job | Missing | Durable one-off requests with exact timestamp or relative delay, optional prompt, reason, metadata and domain retry counters |
| One-off runs on a paused parent | Missing | Keep explicit one-off requests independent of recurring enablement |
| Pending/claimed/completed one-off history | Missing | Migrate and display requests and outcomes; deleting a task cancels pending requests |
| Job title, attributes, editor agent | Name supported; attributes and editor selection absent | Preserve all fields, display attributes and support editor-agent chat |
| Last run, error, creation/update dates and totals | Run history supported; summaries absent | Persist last-run summaries and show dates and enabled/paused/failed/active-one-off totals |
| Configuration versions and restore | Missing | Atomic version snapshots and optimistic concurrency; restoring creates a new version |
| Deployment reconciliation events | No runner image to reconcile | Retain and display historical events; new execution uses the Autonomous service image |
| Chat with the configured editor agent | Missing | Preserve per-job override, platform default and usable-agent fallback |
| Existing scheduled chat transcripts | Separate from Autonomous history | Retain original conversations and expose owner-authorized links from migrated tasks |
| Owner identity and unattended credentials | Owner token exchange already supported | Preserve immutable subjects; resolve older email-only records through an unambiguous verified platform identity mapping |
| Cron concurrency `Forbid` | APScheduler limits process-local jobs only | Durable recurring admission skips a slot while a previous recurring slot remains pending/running |
| Missed-fire deadline | Process-local 60-second window | Imported tasks retain the scheduler's 600-second window; a persisted cursor supports restart recovery |
| Infrastructure retry policy | No scheduled retry policy | Imported tasks retain two bounded retries for runtime client failures, with exponential backoff; authorization failures are not retried |
| Job migration and affected-user message | Missing | Idempotent migration, source receipts, per-owner migration ledger and informational banner |

Implementation order: extend the existing task lifecycle and persistence; add
durable admission and one-off dispatch; expose native MCP tools and compatibility
aliases through the same authenticated boundary; add UI controls; then migrate
and retire the legacy executor in one controlled cutover.

## Cut over an existing installation

1. Back up `schedules`, `schedule_one_off_runs`, `autonomous_tasks`,
   `autonomous_runs`, `autonomous_delayed_runs` and `autonomous_migrations`.
   Keep the original values, rendered workloads and images for rollback.
2. Confirm every owner still has agent-use and Autonomous eligibility. Enable
   the appropriate teams through the existing admin policy configuration before
   cutover. Migration does not grant permissions or provision identities.
3. Stop legacy schedule mutations, suspend only scheduler-owned CronJobs and
   stop the legacy dispatcher. Drain running cron-runner Jobs. Do not replay
   claimed or fired one-offs. Record the UTC cutover timestamp after suspension.
4. Run the candidate image with the same MongoDB settings and execute
   `python -m autonomous_agents.services.scheduler_migration` for a read-only
   preflight. Resolve missing/ambiguous identities, invalid schedules, active
   one-offs or conflicting IDs before proceeding.
5. Deploy the matching UI, Autonomous and MCP images. Set
   `tags.autonomous-agents=true`, `global.scheduler.enabled=false`,
   `autonomous-agents.config.SCHEDULER_MIGRATION_ENABLED="true"`, and
   `SCHEDULER_MIGRATION_CUTOVER_AT` to the recorded timezone-aware timestamp.
   Keep one Autonomous replica. Keep the owner token-exchange configuration.
   Supply MongoDB through External Secrets or `mongodbSecretRef` to select only
   the URI key from an existing application Secret.
6. Verify migrated counts, owners, enabled states, one-offs and history. Verify
   a real MCP-created task and a bounded execution. Delete the now-suspended
   scheduler-owned CronJobs after verifying the new executor.

Expected result: users manage their existing jobs under **Autonomous**, with a
migration notice. **Schedules** disappears from navigation and its URL forwards
to Autonomous. Agents using installed scheduler tools continue to work.

## MCP configuration

When `tags.autonomous-agents=true`, the umbrella chart keeps the scheduler MCP
endpoint and its existing authorization relationships, sets `AUTONOMOUS_API_URL`
to the UI's `/api/autonomous` proxy and removes its scheduler shared-token
dependency. Existing agent tool allowlists continue to work. Grant the additional
native tools to the agents that need them through the normal app configuration:

`create_task`, `list_tasks`, `list_agents`, `get_task`, `update_task`, `delete_task`,
`run_task`, `list_task_runs`, `restore_task_version`.

The proxy validates the caller's bearer or browser session, checks Autonomous
eligibility and agent use, and supplies trusted identity headers to the internal
service. MCP tools cannot select the execution owner's subject.

## Recovery and boundaries

- Source schedule and one-off records are retained. Migrated source records are
  fenced from legacy BFF execution. Re-running migration preserves later edits
  and never recreates deleted migrated tasks.
- Pending requests and recurring cursors survive a restart. A claimed execution
  interrupted by restart is marked failed for inspection, rather than blindly
  replaying potentially completed external actions. Failed runtime requests use
  the configured bounded retry policy. Authorization revocation pauses the task.
- Version snapshots never contain webhook signing secrets. Restores retain the
  current encrypted credentials and immutable ownership.
- Existing scheduled conversations retain their IDs and access checks. New
  Autonomous chat publication remains controlled by
  `CHAT_HISTORY_PUBLISH_ENABLED`.
- Keep one scheduler replica. This change does not make the webhook FIFO or task
  registry distributed. Accepted webhook queue durability remains unchanged.
- Before rollback, stop Autonomous admission and drain its running work, inspect
  the retained source records and reconcile edits made since cutover. Never run
  both execution engines for the same task set.
