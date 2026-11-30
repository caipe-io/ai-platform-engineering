# Aggregate application usage

- Enable with server environment `APP_USAGE_ENABLED=true`; disabled by default.
- Statistics shows app opens and Active Teams below Top Users when usage
  tracking is enabled. The cards use the configured `APP_NAME`.
- Counts admitted authenticated `(app)` layout renders, not unique users,
  sessions, successful page loads, or every client-side navigation.
- Next.js `after()` schedules the write after the response; delivery is best
  effort. A terminated process or failed database write can undercount.
- `app_usage_daily` stores one atomic counter per UTC date, with no email,
  subject, session, URL, IP address, or user-agent fields.
- A MongoDB TTL index expires each counter 30 days after its UTC day starts.
  Collection is skipped if index initialization fails. TTL deletion is
  asynchronous; reads also exclude expired rows immediately.
- `GET /api/admin/stats/app-usage` uses the existing `stats` admin-surface
  authorization gate and returns platform-wide counts.
- Disabling collection disables reads of retained counts. Existing counters
  expire. No old per-user usage events are copied or migrated.

## Integration test

- The optional `src/lib/__tests__/app-usage.integration.test.ts` uses a
  random test database and accepts loopback-only MongoDB URIs.
- Run against a throwaway MongoDB fixture with
  `--setParameter ttlMonitorSleepSecs=1`, setting
  `APP_USAGE_TEST_MONGODB_URI` for that test invocation only.
- It verifies concurrent increments, stored fields, the TTL index, immediate
  query exclusion, and physical expiry. Remove the fixture afterward; never
  point this test at a shared or environment database.
