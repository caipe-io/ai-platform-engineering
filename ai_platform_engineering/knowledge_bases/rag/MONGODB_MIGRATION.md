# RAG MongoDB cutover before CAIPE 1.7

CAIPE 1.7 removes the bundled RAG Redis service and the migration UI, API
and CLI. Complete the cutover on 1.5.x or 1.6.x before upgrading. Keep
the same MongoDB database, the verified external backup and the retained
legacy volume through the rollback window. A fresh installation needs no
migration. A verified deployment with working MongoDB ingestion can proceed
directly to the retention and retirement checks in steps 6 and 7.

This runbook describes the 1.6.x tools. Use the matching release checkout
and images for every migration command. On 1.5.x, follow the
[1.5.0 runbook](https://github.com/caipe-io/ai-platform-engineering/blob/1.5.0/ai_platform_engineering/knowledge_bases/rag/MONGODB_MIGRATION.md).
That UI uses manual writer and backup confirmations and lacks the 1.6.x
drain check and cooperative stop controls.

MongoDB owns RAG metadata, jobs/errors, MCP settings, ontology statistics,
ingestion commands, and preview responses. Milvus and Neo4j retain their
existing responsibilities. Normal RAG operation requires no Redis service. On
1.6.x the RAG server includes the migration client for the explicit admin cutover.

## Startup check in 1.7

A direct upgrade from 1.4 skips migration. RAG checks MongoDB before
creating indexes or starting normal work, even with writes paused. The
`redis-to-mongo` record in `rag_migration_state` must show `verified` or
`live` with the snapshot digest for a migrated installation. The 1.5.x
and 1.6.x UI and CLI all use this record. Never create it by hand.

A MongoDB-only 1.5.x or 1.6.x deployment can have a `live` record without
a digest. RAG accepts that state only without a migration run or legacy
connection settings. It cannot infer the history of an unrelated Redis
instance. Check the original deployment and backup before upgrading.

For a **new RAG database only**, set `global.rag.mongodb.initialize=true`
in Helm or `RAG_INITIALIZE_MONGODB=true` in the environment for first
startup. The new Compose example enables initialization. Remove this
setting after startup. It records a MongoDB-native installation, never
a completed import. If Redis contains prior RAG state, keep it disabled
and complete the cutover on 1.6.x.

The check runs in RAG. Helm does not query the database. A startup
failure cannot protect a volume pruned during an upgrade. Before applying
the chart, verify the installed PVC retention policy and external backup.

## Configuration

- `MONGODB_URI`: existing application MongoDB or Amazon DocumentDB URI.
- `MONGODB_DATABASE`: application database, default `caipe`.
- `MONGODB_TLS_CA_FILE`: optional trusted CA bundle path.
- `RAG_WRITES_PAUSED=true`: maintenance gate for HTTP mutations, scheduled
  reloads/cleanup, command claims, and ontology scheduling. Restart processes
  when changing this environment variable.
- Helm: `global.rag.mongodb.existingSecret`, `uriKey` (default `MONGODB_URI`),
  `database`, optional `caConfigMap` and `caKey` (default `global-bundle.pem`).
  The CA mounts at `/etc/rag-mongodb-ca/ca.pem`. The URI must use that path if
  it includes `tlsCAFile`; use `readPreference=primary` and `retryWrites=false`
  with DocumentDB. Coordination explicitly uses primary reads.
- Helm maintenance gate: `global.rag.writesPaused=true` applies to all three
  RAG consumers. URI credentials stay in the existing Secret.
- Enable the admin cutover with `global.rag.redisMigration.enabled=true`. The
  RAG server uses the bundled `rag-redis` service. For a custom legacy service
  or authenticated Redis, set `global.rag.redisMigration.existingSecret` and
  optionally `uriKey` (default `RAG_LEGACY_REDIS_URL`). Point it at the dedicated
  legacy RAG store. The new platform Redis cache has its own lifecycle and PVC.
- Compose reuses `caipe-mongodb`; include the `caipe-mongodb` profile or supply
  an external URI. Run the
  matching 1.6.x Compose configuration and Mongo-backed images during cutover.
- To run the cutover in development Compose, keep the old project name and
  enable `rag-legacy-migration` so `rag-redis` mounts the original
  `rag_redis_data` volume. Set `RAG_WRITES_PAUSED=true` and
  `RAG_REDIS_MIGRATION_ENABLED=true`. A custom legacy URL can be passed in the
  invoking environment as `RAG_LEGACY_REDIS_URL`.

Collections use the `rag_` prefix. Jobs use indexed native fields and atomic
counters; errors and ontology examples occupy separate documents. Metadata and
ontology facades preserve their public interfaces and legacy identifiers.
Every ingestion path acquires a renewable datasource lease. Worker callbacks
carry its token through API calls; stale workers cannot replace current metadata or job
state. Long server requests also renew their claims. Vector batch mutations
check ownership after embeddings; graph writes check immediately before the
external call. MongoDB and the external stores have no shared transaction, so
a mutation already in flight can finish after a lease is lost. Explicit retry
reconciles partial ingestion; automatic replay is disabled.
Expired claimed commands fail their jobs and require explicit retry. Unclaimed
commands remain queued across restarts. Preview results expire after five
minutes; reads enforce expiration before asynchronous TTL cleanup.

For live ingestion controls after cutover, see [Pause a running MongoDB deployment](README.md#pause-a-running-mongodb-deployment).

## Prepare the CLI environment

Use a virtual environment with `common[migration]` installed. The Redis client
is a migration extra, never a runtime requirement. Run the tool with the same
MongoDB URI/database and CA settings as the deployment:

```bash
.venv/bin/python -m common.migrations.redis_to_mongo dry-run \
  --redis-url "$LEGACY_RAG_REDIS_URL"
```

The UI and CLI read only RAG-owned legacy key patterns. They reject unsupported
record types and active `in_progress` jobs. Snapshot files contain sensitive
application metadata and are written with mode `0600`; store them alongside
protected database backups. Do not commit snapshots.

## Staged cutover

1. Verify the [protected UI connection](README.md#configure-the-admin-connection)
   and deploy matching UI and RAG server versions before starting a drain.
   Inventory **all** writers: RAG server, every structured and document
   ingestor replica, ontology agent, scheduled ingestion, and cleanup jobs.
   Block new mutations; stop schedules and new command claims. Drain active
   work. Explicitly terminate abandoned legacy jobs through the existing API
   before taking the final snapshot; do not replay partially completed work.
2. Back up legacy Redis externally, including its persistence files. Keep
   this backup outside the future evicting cache and verify it is readable.
3. Upgrade to the new chart with **`rag-stack.rag-redis.enabled=true`**
   (`rag-redis.enabled=true` for the standalone RAG chart),
   `global.rag.writesPaused=true`, and the target MongoDB configuration. Set
   `global.rag.redisMigration.enabled=true` for the UI workflow. Keep old
   producers stopped and keep normal traffic paused. Redis-backed releases
   without the admin gate require stopping their processes externally.
4. Verify `helm get manifest` for this retained release contains
   `helm.sh/resource-policy: keep` on the legacy Redis PVC. A live PVC patch
   alone is insufficient: Helm must record the retention annotation in an
   installed release **before** a later upgrade disables the dependency.
5. Under **Admin → Security → Access operations
   → Migrations**, open **RAG storage migration**. On 1.6.1, choose
   **Review RAG migration** in the updates list. Choose **Drain legacy RAG**.
   The check briefly pauses writes on the dedicated legacy Redis service,
   rejects other connected clients or active jobs and records a digest. It
   requires Redis permission for `CLIENT LIST`, `CLIENT PAUSE WRITE` and
   `CLIENT UNPAUSE`. Disconnect inspection tools too. Keep producers stopped
   throughout cutover because a disconnected client can reconnect later.
   If jobs remain active, finish them on the old service or explicitly
   terminate abandoned jobs there and refresh the external backup.
   Check that the external backup matches the drained source. Confirm it
   and choose **Start migration**. Confirmation is bound to the displayed
   drain ID. If another administrator replaces the drain, refresh, verify
   the backup for that drain and confirm again.
   The server checks the source again and compares digests before saving a
   private copy of the snapshot, importing and verifying it. If the source
   changed, repeat the drain and verify a fresh backup.

   Monitor the import progress bar and stage logs. Verification reports
   scanned records separately. Stop requests are cooperative.
   Wait for the current operation to stop before resuming. Keep writes paused
   and retain the backup. Resume uses the sealed snapshot when available.
   Stable snapshots resume at the last durable record checkpoint. If records
   have expiration deadlines, the import replays from the start because the
   set of live records can change. Stopping never deletes imported state.
   For a mixed rollout, keep writes paused. A legacy UI cannot start or
   resume a stopped run on the new server. A new UI blocks migration actions
   on a legacy server. Restore matching versions with drain support and
   refresh the page. Never downgrade during a running migration. A completed
   stop reserves the run against older workers. To recover after a downgrade,
   roll the compatible server and UI forward, inspect the stopped run, confirm
   the backup again and choose **Resume migration**. Do not clear the lease
   or remove the snapshot. Direct API clients request status with
   `X-RAG-Migration-Version: 2` and submit `backup_verified: true` together
   with the returned `drain_id` for start or resume.
   The CLI alternative follows below.
6. After verification, remove the maintenance gate and restart the server,
   ingestors, and ontology agent. Confirm datasource ownership, jobs, preview,
   periodic/manual reload, and ontology behavior. Retain the original Redis
   backup and PVC through production acceptance.
7. Before upgrading, confirm the protected backup and the PVC retention
   annotation in the installed release. Remove `global.rag.redis`, `global.rag.redisMigration`
   and `rag-stack.rag-redis` overrides (standalone charts use `rag-redis`).
   The 1.7 Helm upgrade removes the legacy workload and service. Verify
   the retained PVC is still bound to the original volume. With Compose,
   retire only the legacy Redis container and keep `rag_redis_data`.
   Preserve the separate `caipe-redis` cache and its credentials. Keep
   MongoDB migration markers and snapshots. Decide when to dispose of
   retained storage separately after the rollback window.

## CLI cutover

Freeze legacy Redis writes and take the final logical snapshot. Use a pause
duration that covers snapshot, import, and verification. Keep all legacy
producers stopped for the entire cutover.

```bash
.venv/bin/python -m common.migrations.redis_to_mongo snapshot \
  --redis-url "$LEGACY_RAG_REDIS_URL" --freeze-seconds 1800 \
  --snapshot /protected-backups/rag-state.json
.venv/bin/python -m common.migrations.redis_to_mongo import \
  --snapshot /protected-backups/rag-state.json
.venv/bin/python -m common.migrations.redis_to_mongo verify \
  --snapshot /protected-backups/rag-state.json
```

Both migration paths require an empty RAG destination or a retry of the
identical unfinished import through the same interface. The stored digest
permits idempotent recovery.
Verified or runtime-activated destinations reject reimport. Existing UI
ingestion configuration is outside the migrated collections. Verification
checks logical values, job membership, numeric heuristic sums, ordered
error/example lists, pending commands, and absolute expiration times. Legacy
queues without logical ingestor IDs are normalized to their addressed queues.
Investigate any verification difference before allowing writes.

## If 1.7 rejects an unfinished migration

Stop the upgrade and keep both stores and the original backup. Version 1.7
checks the migration state before creating indexes. An interrupted snapshot
can leave a run record even if a later 1.5.x or 1.6.x restart marks the database
`live`. A run without a verified snapshot digest still needs recovery.

On 1.6.x, retry the same unfinished import if the destination accepts it.
If the destination is already live, recover from the pre-cutover backup in
isolation or migrate the verified Redis backup to an empty destination.
Reconcile any subsequent writes and verify ingestion before switching over.
Do not delete the run record or change the marker to bypass the check.

## Rollback after MongoDB accepts writes

Use the migration tooling from a 1.6.x checkout or package for the reverse export, including when the MongoDB writes happened under 1.7.

Restoring the original Redis snapshot loses changes made after cutover. Pause
all MongoDB producers again, drain/terminate active work, and reverse-export
**current** MongoDB state into a newly provisioned empty legacy Redis database
with persistence enabled and eviction disabled:

```bash
.venv/bin/python -m common.migrations.redis_to_mongo reverse-export \
  --redis-url "$ISOLATED_ROLLBACK_REDIS_URL" \
  --snapshot /protected-backups/rag-current-state.json
```

The tool refuses an unverified MongoDB import, a nonempty Redis target, or
active ingestion commands/jobs. Drain or let pending preview commands expire
before exporting a queue with mixed
deadlines, because a legacy Redis list cannot represent per-command TTLs. Verify
the reverse-export using a fresh logical Redis snapshot and compare it with
`rag-current-state.json`, then point the legacy images at that isolated target.
Only resume writers after verification. Preserve both backups independently.

## Validation

- `RAG_TEST_MONGODB_URI` enables isolated real-database tests for claims,
  counter concurrency, recovery, TTL visibility, and completed and interrupted cutover markers.
- Run these tests against both MongoDB and the target DocumentDB version.
- Record cold/restart recovery, command queue delay, database errors, and
  failed/expired worker leases during the deployment soak.
