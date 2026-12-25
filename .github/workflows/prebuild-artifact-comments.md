# Prebuild artifact comments

The status action uploads a ZIP containing `status.json`. A final status can
send a best-effort `repository_dispatch` notification. The event starts a
refresh. Neither the event nor the previous comment supplies publication rows.

## Discovery

- Search automatic runs by the current PR head SHA.
- Deduplicate runs, ignore expired artifacts, and match the full PR and SHA.
  For each component use GitHub artifact time and ID to order updates.

## Trust boundaries

The reconciler checks out the trusted workflow revision without persisting
credentials. The App reads Actions data and writes PR comments. Only comments
from its own bot with the expected marker are eligible for updates or archival.

Before consuming artifacts and again before publishing, check that the PR is
open, internal and still on the same SHA. Require an allowed producer path,
repository and event. Read one bounded
JSON member (64 KiB maximum) directly from each archive (1 MiB maximum).
Rebuild registry commands and run links from checked fields. These statuses
report producer claims, not independent proof of registry contents.

## Failed and missing records

- Retry empty discovery up to three attempts while uploads become visible.
  Filtered searches stop at ten pages of 100 runs. Each refresh considers
  at most 256 distinct names and downloads at most 256 archives including
  fallback copies, excluding retries.
- Skip malformed records and expired downloads (HTTP 410). Log the artifact
  ID, producer run ID and reason. Try older copies and use the newest valid
  status per component. A component with no valid copy can disappear when
  other components update.
- Retry temporary download failures up to five attempts. Authentication
  errors, exhausted retries, incomplete listings and exceeded limits stop
  reconciliation before publication. A stale PR or an empty set of valid
  rows also leaves the comment unchanged.

## Verification

Run the mocked regression suite with
`uv run --no-project --with pytest==9.1.1 --with PyYAML==6.0.3 pytest .github/scripts/tests -q`.

Only automatic PR runs are accepted. Manual fanout requires an independent
binding to the authorized PR and head before its results can be included.
