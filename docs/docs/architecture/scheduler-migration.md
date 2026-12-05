# Move Scheduler jobs to Autonomous

Existing jobs move into **Autonomous**, under their execution agent. The owner
sees a message explaining the move. Schedules, paused states, attributes, version
history, previous chats and one-off requests stay available in task dialogs.
Scheduler stays available behind its existing enable flag until cutover. Its
implementation, UI, Helm chart and build workflows remain in this increment.
Removing them is a separate follow-up after migration is verified.

## Manage a migrated job

1. Open **Autonomous** and expand the relevant agent.
   Agent headers group active, paused, running and failed counts into compact badges before expansion. Only nonzero counts appear, without a separate task total. Empty agents show **No tasks**.
   Select a failed last run to inspect its error or run history.
2. Select the task name for its settings, previous chats, one-offs and versions.
3. Use **Edit**, **Pause** or **Resume** to change the recurring job. **Run now**
   executes it once without changing its schedule or paused state.
4. Open **One-off runs** to schedule a separate run, or **Version history** to
   restore saved settings as a new version.

The MCP task controls and agent task tables were introduced separately. This
change preserves the remaining Scheduler data and execution behavior and adds
the migration path. It does not remove Scheduler implementation files.
Chat-based editing is outside this change. Editor-agent identifiers remain in
imported data and the installed MCP compatibility contract.

## Cut over an existing installation

1. Deploy the new UI, Autonomous and MCP images with the existing database and
   owner token-exchange configuration. Set `global.scheduler.enabled=false`,
   `caipe-ui.config.SCHEDULER_ENABLED="false"` and
   `autonomous-agents.config.SCHEDULER_MIGRATION_ENABLED="true"`.
2. Keep one Autonomous replica. Startup validates owners and definitions, imports
   tasks and fences the legacy records automatically. No manual CronJob
   suspension, runner drain or cutover timestamp is required. Invalid definitions,
   ambiguous owners or task-ID collisions stop migration before any writes.
3. Open **Autonomous** to check the migrated tasks and owner-visible notice.
   A one-off already due or in flight at cutover is marked failed for inspection
   and never replayed automatically. An old run may finish; a boundary occurrence
   may be missed. Review its chat before using **Run now** if needed.
4. The migration switch may then be disabled. Notices remain available from the
   per-owner migration ledger. The later retirement PR removes obsolete source
   and deployment files.

For an optional read-only preflight, run the Autonomous image with the same database
configuration: `python -m autonomous_agents.services.scheduler_migration`.
The command writes only with `--apply`. Normal deployment uses startup migration.

Source records remain as audit receipts. Legacy Scheduler reads and writes
exclude migrated records, and its chat entry point rejects migrated job IDs.
The chart rejects enabling migration while the Scheduler enable flag is true.
This prevents the retained legacy path from reclaiming migrated jobs. Repeating migration preserves edits
and does not recreate a deleted migrated task. Restarting resumes pending
one-offs and recurring cursors. An interrupted claimed run is marked failed for
inspection, rather than replaying uncertain external effects.

## Installed MCP clients

The optional Autonomous MCP still uses the shared `mcp-server` chart. Keep
`tags.mcp-autonomous=true` and grant its tools through the normal agent editor.
All ten installed Scheduler tool names are compatibility adapters to the same
Autonomous lifecycle. There is no separate Scheduler process or shared service
token. Installed clients keep their `X-CAIPE-Caller-Token` header; native clients
use `Authorization`. Both carry the caller's JWT, verified by the authenticated
UI API before applying Autonomous entitlement and task ownership checks.

To retain existing catalog IDs and allowlists, route the old gateway path using
the existing extra-target configuration, pointing it at the same MCP Service:

```yaml
global:
  agentgateway:
    extraMcpTargets:
      - id: scheduler
        pathPrefix: /mcp/scheduler
        host: '{{ .Release.Name }}-mcp-autonomous-mcp.{{ .Release.Namespace }}.svc.cluster.local'
        port: 8000
        protocol: StreamableHTTP
        providerTokenAuth: true
```

Merge this entry with existing extra targets. The authenticated UI proxy derives
caller identity, checks Autonomous eligibility and agent-use authorization, and
the backend applies task ownership. Installed scheduling clients cannot select
another execution owner.

Imported cron expressions explicitly retain Unix weekday numbering and the
union of restricted day-of-month/day-of-week fields. Existing Autonomous tasks
retain their APScheduler dialect. Imported tasks keep a 600-second missed-fire
window, recurring overlap prevention and two bounded retries for connection failures before execution. Signing
secrets are excluded from version snapshots and preserved during restoration.

The existing token-exchange client/Secret names containing `scheduler-runner`
remain because Autonomous already uses those credentials. They do not deploy
or transfer ownership back to Scheduler.

Before rollback, stop Autonomous admission, drain its work and reconcile any
post-cutover edits against the retained source records. Never run both engines
for the same jobs.
