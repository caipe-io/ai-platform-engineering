# Move Scheduler jobs to Autonomous

Existing jobs appear in **Autonomous**, grouped under their execution agent.
Affected owners see a notice explaining the move. Schedules, paused states,
attributes, saved versions, previous chats and one-off requests remain available.
Scheduler's implementation, chart and build workflows stay in this PR. Their
removal is a separate change.

## Manage a migrated job

1. Open **Autonomous** and expand its agent. Compact badges show nonzero active,
   paused, running and failed counts. Select a failed last run to inspect it.
2. Select the task name to open settings, previous chats, one-offs and versions
   in its bounded dialog.
3. Use **Edit**, **Pause** or **Resume** for recurring settings. **Run now** runs
   it once without changing the recurring schedule or paused state.
4. Use **One-off runs** for a separate scheduled run. **Version history** restores
   saved settings as a new version, including their saved enabled state.

Chat-based task editing is outside this change.

## Enable automatic migration

Deploy the migration build with the existing database and owner token-exchange
configuration. Set these existing Helm settings together:

```yaml
global:
  scheduler:
    enabled: false
caipe-ui:
  config:
    SCHEDULER_ENABLED: "false"
    SCHEDULER_MIGRATION_ENABLED: "true"
autonomous-agents:
  config:
    SCHEDULER_MIGRATION_ENABLED: "true"
```

Keep one Autonomous replica. On startup, after connecting to the database and
before registering or dispatching tasks, Autonomous validates the source set and
imports it. The chart rejects enabling migration alongside the Scheduler service.
Both components must opt in together; mismatched migration settings fail chart validation.

Invalid definitions, unverified or ambiguous owners and unrelated task-ID
collisions stop migration before import writes. A missing subject can be resolved
only from the platform's existing verified user mapping. Migration never creates
an execution identity or guesses an owner.

Each source schedule is fenced before its task is created, and its one-off rows
are fenced before copying. An automatic time saved on its source receipt defines
the boundary. Pending future one-offs stay pending; already due or in-flight work
is retained as failed for inspection, without replaying uncertain effects. An old
run that already fetched its settings may finish, and a boundary occurrence may
be missed. Its owner can inspect the chat before choosing **Run now**.

After deployment, owners manage the imported tasks in **Autonomous**. The migration
switch can be disabled in both components afterward. Source receipts remain, and
owners see the notice while they still have migrated tasks.
Disabling the switch does not transfer execution back to Scheduler.
If YAML omits `enabled` for an already-disabled Scheduler MCP entry, startup
keeps it disabled. An explicit YAML value remains authoritative.

## Existing agents and history

Stored agents that selected Scheduler tools are moved to their native Autonomous
MCP equivalents during migration. Existing ownership and other provider
connections remain unchanged. Start a **new chat** to use the updated agent
configuration; older conversations retain their saved configuration and history.
There is no permanent legacy scheduling API or gateway alias in this change.

Enabling the migration switch opts in to these native tool capabilities.
For example, `update_schedule` becomes `update_task`, which supports changing
trigger types as well as cron settings. Enable migration only when these native
capabilities match the agents' intended permissions. Task ownership, agent access
and minimum recurring intervals remain enforced.

The native Autonomous MCP continues to use the shared `mcp-server` chart. Enable
it with `tags.mcp-autonomous=true` and keep the normal caller-token and owner
exchange configuration. This change does not introduce another MCP deployment.

Imported cron expressions retain Unix weekday numbering and restricted
day-of-month/day-of-week union behavior. Existing Autonomous schedules retain
their configured dialect. Imported jobs use the established 600-second missed-fire
window, overlap prevention and bounded connection-failure retry policy supplied
by Autonomous.

Repeating migration resumes interrupted copies, preserves edits to imported
Autonomous tasks and does not recreate a task its owner deleted. Source records
remain audit receipts. Scheduler reads, claims and writes exclude fenced records,
so the retained implementation cannot reclaim them. The existing token-exchange
client and Secret names containing `scheduler-runner` remain because Autonomous
already uses those credentials; they do not restart Scheduler.

The migration module also provides an optional read-only preflight:
`python -m autonomous_agents.services.scheduler_migration`. Its `--apply` option
is for explicit administrative execution; normal deployment runs migration
at startup.
