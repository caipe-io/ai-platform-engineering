# Contract: Team worker `/team` (changes)

Builds on [the identity contract](../../2026-12-11-agent-team-identity/contracts/team-worker.md).

## Request

`roster[]` members may carry `sandbox`:

```json
{"role": "risk", "actor_key": "<32 hex>", "agent_id": "a2a-remote-example-risk", "did": "did:key:z6Mk…",
 "sandbox": {"tool": "claude-code", "listener": "example-risk"}}
```

- No key is loaded for a sandbox member.
- Its role is delegated, signed by the coordinator; only the bound DID may answer the delegation.
- It does not join the group exchange; the coordinator relays its notes to the actor teammates.

## Progress frames

`refused` gains reasons `SANDBOX_TIMED_OUT`, `SANDBOX_FAILED` and `SANDBOX_NO_ANSWER`. These may arrive after work has started, only for sandbox roles, and remove the role from the rest of the turn.

## Result

- `actors[]`: actor-runtime entries are unchanged, `{role, actor, uid, created}`. Sandbox entries are `{role, runtime: "sandbox"}`.
- `refused[]`: may include the sandbox reasons above.
- `contributions`, `replies`, `identities`, `deliveries`: unchanged. `identities` lists the bound DID for sandbox roles too.

## Limits

- 30 s per delegated task.
- Answers are cut to 4000 characters.
- The 118 s turn budget and 72-frame bound are unchanged.
