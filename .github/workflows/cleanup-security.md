# Image/chart cleanup proposal

This is an unaccepted implementation proposal, preserved for independent review.

| Path | Code and credentials | Artifact/cache handling |
|---|---|---|
| Image/chart cleanup | Forks skipped, matching current publisher support; image cleanup action from base SHA; package deletion scoped to branch tags | Rejects mixed stable/prebuild tags; preserves shared child digests; no cache |

Local tests do not prove live GitHub behavior. Review the issue acceptance criteria
and record controlled live run evidence before claiming completion. Scan enforcement
is tracked separately in #2631; broader CI restructuring remains under #1906.

Fork publishing is unsupported by current publishers; validate cleanup against
that publishing contract. Do not perform registry deletion as part of local checks.
