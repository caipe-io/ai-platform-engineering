# Manual prebuild proposal

This is an unaccepted implementation proposal, preserved for independent review.

| Path | Code and credentials | Artifact/cache handling |
|---|---|---|
| Manual prebuild | Default-branch dispatch; write/maintain/admin caller; same-repository open `prebuild/*` PR; immutable head SHA; no inherited secrets | Internal branch code remains trusted publishing input; Docker cache scopes are prebuild-specific |

Local tests do not prove live GitHub behavior. Review the issue acceptance criteria
and record controlled live run evidence before claiming completion. Scan enforcement
is tracked separately in #2631; broader CI restructuring remains under #1906.

Authorized same-repository code and configuration remain trusted inputs; these
changes do not make arbitrary contributor code safe to execute.
