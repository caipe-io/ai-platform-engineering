# Application caching

CAIPE uses explicit cache-aside calls for expensive read models. MongoDB owns
durable application state; the optional platform Redis holds replaceable JSON
snapshots. Authorization and effective resource scope are resolved before a
cached domain operation.

```mermaid
flowchart LR
  Request --> Authorization
  Authorization --> Cache[Scoped cache lookup]
  Cache -->|fresh or usable stale| Response
  Cache -->|miss or refresh| Loader[Coordinated loader]
  Loader --> Database[MongoDB, bot directories or public release posts]
  Database --> Snapshot[Complete JSON snapshot]
  Snapshot --> Cache
```

## Read policies

| Data | Fresh window | Total hard lifetime | Scope |
| --- | --- | --- | --- |
| Slack users and emoji | 24 hours | 7 days | Workspace and bot credential fingerprint |
| Slack member channels | Configurable, default 60 minutes | Same as the fresh window | Workspace and bot credential fingerprint |
| Webex group spaces | Configurable, default 60 minutes | Same as the fresh window | Bot ID and credential fingerprint |
| Insights statistics and Feedback | 60 seconds | 5 minutes | Current effective admin or personal scope and filters |
| Platform health | 5 seconds | 5 seconds | UI version and diagnostics mode |
| Platform settings | 10 seconds | 10 seconds | Current permission check, database revision and deployment defaults |
| Admin navigation and autonomous eligibility | 10 seconds | 10 seconds | Actor, organization and applicable simulation or navigation inputs |
| Successful grant repairs | 10 seconds for agent lists, 60 seconds for admin baselines | Same as the fresh window | Requested tuples and profile or agent revision |
| Keycloak migration health summary | 60 seconds | 60 seconds | Authorized admins with the same realm and client settings |
| Statistics bot-owner IDs | 15 seconds | 15 seconds | Conversation collection |
| Public GitHub release listings and posts | 10 minutes | 10 minutes | Source URL |
| Configured repository comparisons and Markdown | 10 minutes | 10 minutes | Approved repository and refs or path, in-process only |

- Only policies with a longer hard lifetime can serve a stale snapshot
  during background refresh. Channel and space lists expire at their TTL.
- A complete successful loader result replaces the snapshot atomically.
- Local coalescing and renewable Redis leases coordinate refreshes.
- Hard expiration limits data age during upstream failures.
- Redis errors trigger a cooldown and bounded local fallback.
- Expensive loaders have bounded concurrency and queue waits.
- A non-positive fresh TTL disables caching for that operation.

### Authorization and refresh

- Navigation hints can lag changes until their TTL expires. Protected actions
  check access independently. Available agents always recheck ownership,
  permissions and app policy. Only successful grant repairs can be skipped.
- A Platform Config PATCH changes the MongoDB revision with the settings.
  Replicas use the new key even if Redis is temporarily unavailable.
- Release announcements recheck admission and repository approval on every
  configured read. Private repository content stays in process memory with
  `localOnly`. Local checkout paths and files never enter Redis.
- Slack and Webex cache complete lists before search and paging. A successful
  zero-TTL read evicts the local and shared snapshot. A replica that already
  holds a copy can retain it until its own TTL expires. Credential rotation
  selects a different key immediately.
- Use a separate cache database for each deployment. Tokens, authorization
  clients and request-local state remain outside the shared response cache.

## Adding a cached operation

The UI helper lives in `ui/src/lib/server-cache.ts`. Compute the caller's current
authorization scope first, then include that scope and every effective filter in
the key. Cache JSON values and propagate loader failures.

```typescript
const result = await getOrLoad({
  namespace: "example.summary",
  freshMs: 60_000,
  staleMs: 300_000,
}, { scope: effectiveScope, filter }, async () => loadSummary(filter));
```

`staleMs` is the total lifetime from computation, including the fresh window.
The Python directory helper provides the same policy with seconds in
`integrations/slack_bot/utils/cache.py`. Cache metrics expose hits, misses,
shared loads, failures, Redis errors and accumulated snapshot age.

## Deploying platform Redis

- Enable `caipe-redis.enabled` in the parent Helm chart.
- Provide `caipe-redis.auth.existingSecret.name/key` containing the Redis password.
- Create a Secret containing `CAIPE_CACHE_REDIS_URL`, including the matching
  password and the `<release>-caipe-redis:6379` service address.
- Set `cacheRedis.enabled=true` on each participating subchart
  (`caipe-ui`, `slack-bot` or `webex-bot`). Point each
  `cacheRedis.existingSecret.name/key` at the URL Secret.
- Defaults use AOF, snapshots, a retained 1 GiB PVC, `maxmemory=512mb`,
  `allkeys-lru`, and a 1 GiB container memory limit.
- The service is ClusterIP. An ingress NetworkPolicy admits the same-release
  UI and Slack bot pods, plus Webex pods when the Webex bot and its cache
  are both enabled. Apply workload mTLS to Redis and its clients when using
  a service mesh.
- Use a new cache PVC. Retain the legacy RAG Redis volume through the documented
  migration and rollback window. CAIPE 1.7 removes the bundled RAG Redis service.

For Compose, add the `caipe-cache` profile and set
`CAIPE_CACHE_REDIS_URL=redis://caipe-redis:6379/0`. Its host port is bound to
loopback. When running the tracing profile too, set `CAIPE_CACHE_REDIS_PORT=6380`
to leave host port 6379 available for Langfuse Redis. Containers continue to
use port 6379. The first-install profile set works with caching disabled.
