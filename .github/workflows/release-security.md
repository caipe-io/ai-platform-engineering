# Version preparation proposal

This is an unaccepted implementation proposal, preserved for independent review.

| Path | Code and credentials | Artifact/cache handling |
|---|---|---|
| Version preparation | Same-repository non-Dependabot PR; exact head SHA; actions restored from base; push token minted after preparation | No persisted checkout credential; no shared cache; normal non-force push rejects a moved branch |

Local tests do not prove live GitHub behavior. Review the issue acceptance criteria
and record controlled live run evidence before claiming completion. Scan enforcement
is tracked separately in #2631; broader CI restructuring remains under #1906.

Authorized same-repository code and configuration remain trusted inputs; these
changes do not make arbitrary contributor code safe to execute.
