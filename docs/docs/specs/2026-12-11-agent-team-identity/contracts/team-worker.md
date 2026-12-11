# Contract: BFF → team worker (`POST /team`, v2)

Transport is unchanged: HTTP over the Unix socket `CAIPE_SLIM_TEAM_SOCKET`, NDJSON progress when `Accept: application/x-ndjson`.

## Request

```json
{
  "group": "<32 hex>",
  "text": "<1..4000 chars>",
  "roster": [
    {"role": "risk", "actor_key": "<32 hex>", "agent_id": "a2a-remote-example-risk", "did": "did:key:z6Mk..."}
  ]
}
```

- `roster` contains **only admitted** teammates (1..6), unique by role, `actor_key`, `agent_id` and `did`.
- `agent_id` and `did` are new in v2. A v1 body (no `agent_id`/`did`) is rejected with 400.

## Worker obligations

1. For each roster entry, load `<keysDir>/<agent_id>.key`.
   - Missing or unreadable → refuse that role with `DENY_NO_IDENTITY`.
2. Derive the DID from the key.
   - Mismatch with `did` → refuse that role with `DENY_NO_IDENTITY`.
3. Connect every member to the shared node `SLIM_ENDPOINT`:
   - over TLS verified with `SLIM_TLS_CA`;
   - with `SLIM_AUTH_TOKEN_FILE` holding a current Keycloak token.
4. Members are named `<role>-<group>`. `SLIM_MEMBER_DIDS` is exactly the coordinator DID plus the invited DIDs.
5. Never pass key material on the command line; keys go through the environment of the member process only.

## New progress frame

```json
{"type": "refused", "role": "risk", "reason": "DENY_NO_IDENTITY"}
```

- Emitted before `started` frames.
- If every role is refused, the stream ends with `{"type": "error"}`.

## Result

The result is unchanged, plus:

```json
{"refused": [{"role": "risk", "reason": "DENY_NO_IDENTITY"}], "identities": [{"role": "summarizer", "did": "did:key:z6Mk..."}]}
```

The BFF rejects a result whose `identities` do not equal the DIDs it sent for the admitted roles.
