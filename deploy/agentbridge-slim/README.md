# AgentBridge SLIM team worker

Runs `@team` turns for Agent Teams. The CAIPE UI server (BFF) decides **who** may
take part; this worker proves **which identity** each teammate presents and runs
the collaboration on the shared SLIM node.

```mermaid
flowchart LR
  BFF[caipe-ui BFF] -- "Unix socket: POST /team v2<br/>admitted roster + bound DIDs" --> W[team_worker.py]
  W -- "client credentials" --> KC[Keycloak]
  W -- "AgentBridge members<br/>TLS + bearer token" --> N[(Shared SLIM node)]
  W -- "Unix socket" --> B[actor_broker.py] --> S[Substrate actors]
```

| File | Purpose |
|---|---|
| `team_worker.py` | `POST /team` over `/run/slim-team/team.sock`; contract in `docs/docs/specs/2026-12-11-agent-team-identity/contracts/team-worker.md` |
| `identity.py` | Loads `<keys-dir>/<agent-id>.key` and derives its Ed25519 `did:key` |
| `node_token.py` | Keeps `SLIM_AUTH_TOKEN_FILE` current with a Keycloak client-credentials token |
| `provision_identity.py` | Operator CLI: creates a key and prints its public binding |
| `actor_broker.py` | Provisions and invokes the approved Substrate actor templates |

## What the worker enforces

- Each teammate's key must derive the DID the BFF bound to it; otherwise the role is refused with `DENY_NO_IDENTITY`.
- AgentBridge must report the same DID for that key (`slim whoami`).
- `SLIM_MEMBER_DIDS` is exactly the coordinator plus the admitted teammates.
- Keys reach AgentBridge only through the member process environment, never `argv`, logs or responses.
- Keys are read every turn, so a rotated Secret applies without a restart.

## Configuration

| Variable | Required | Meaning |
|---|---|---|
| `SLIM_ENDPOINT` | yes | Shared node `host:port` (HTTPS; no scheme means HTTPS) |
| `SLIM_TLS_CA` | yes | CA bundle that signs the node's certificate |
| `CAIPE_SLIM_TEAM_KEYS_DIR` | no | Key directory, default `/etc/slim-team/keys` (mount the keys Secret here, read-only) |
| `CAIPE_SLIM_TEAM_TOKEN_URL` | yes | Keycloak token endpoint for the `caipe-slim-team` client |
| `CAIPE_SLIM_TEAM_CLIENT_ID` | yes | Usually `caipe-slim-team` |
| `CAIPE_SLIM_TEAM_CLIENT_SECRET_FILE` | yes | File holding the client secret |
| `CAIPE_SLIM_TEAM_TOKEN_FILE` | no | Token file AgentBridge reads, default `/run/slim-team/token/node.jwt` (use a memory-backed volume) |
| `CAIPE_SLIM_TEAM_TOKEN_URL_ALLOW_HTTP` | no | `true` only for a private local network such as Compose |

The worker refuses to start without `SLIM_ENDPOINT`, `SLIM_TLS_CA` and the token settings.

The socket is created with group `65533`; run the pod with that supplemental group and give it to `caipe-ui` too.

## Provision identities

Run once per teammate and once for the coordinator, on a trusted machine:

```bash
uv run python provision_identity.py --keys-dir ./keys coordinator
uv run python provision_identity.py --keys-dir ./keys --cid <approved-directory-cid> a2a-remote-example
```

1. Store every `./keys/*.key` file in one Secret mounted at `CAIPE_SLIM_TEAM_KEYS_DIR`. Delete the local copies.
2. Merge the printed teammate bindings (not the coordinator) into the UI's `CAIPE_SLIM_TEAM_IDENTITIES` JSON.

## Rotate a key

1. `provision_identity.py --rotate ...` for that agent.
2. Update the Secret and the agent's `did` in `CAIPE_SLIM_TEAM_IDENTITIES` together.

Until both match, that teammate is refused with `DENY_NO_IDENTITY`; the rest of the team still runs.
A new Directory approval (new CID) also needs a new binding, or the teammate is refused with `DENY_RECORD_CHANGED`.

## Develop

```bash
uv sync
uv run pytest
```

Tests use `tests/fake_agentbridge.py` instead of the real CLI and a local TCP listener instead of the node.

The image pins AgentBridge `0.8.1` and verifies the release archive's SHA-256 for `amd64` and `arm64`.
