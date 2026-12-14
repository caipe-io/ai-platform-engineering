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
- With `discussion: true` and two or more analysts, analysts exchange notes over SLIM and reply once (frames tagged `round: 2`), only if 50 s of the 118 s budget remain.
- A roster member with `sandbox` is played by an operator-run sandbox (`sandbox/README.md`):
  - the worker holds no key for it and runs `agentbridge delegate --to <its DID>` signed as the coordinator;
  - only that DID may answer, and the sandbox never joins the group; the coordinator relays its notes;
  - a 30 s limit per task; a timeout, failure or empty answer makes it sit out (`SANDBOX_*` refusals);
  - one log line per delegation (role, DID, outcome, duration), never task or answer text.
- Known gap: the bridge takes a delegated prompt only as an argument, so it is visible in the worker
  container's process list until `delegate` accepts stdin.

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

## Shared SLIM node

One data-plane node, no control plane. It accepts a connection only when:

- TLS succeeds against the node certificate;
- the bearer token verifies against the Keycloak realm JWKS, with `aud=caipe-slim-node`;
- the token's `azp` is the node client, `caipe-slim-team`.

The node keeps no state between turns; groups and invites are per turn.
Run one replica: without a control plane, two nodes do not share routes.

## Keycloak client

`init-token-exchange.sh` creates or reconciles the confidential client when `KC_SLIM_TEAM_CLIENT_ID` is set:

- service-account only (client credentials), no user login;
- audience mapper `slim-node-audience` adds `caipe-slim-node`;
- access tokens last 15 minutes; the worker refreshes at 3 minutes left.

## Deploy with Helm

```yaml
global:
  slimTeam:
    enabled: true
slimTeam:
  node:
    tlsSecret: slim-node-tls        # kubernetes.io/tls; SAN <release>-slim-node
    oidc:
      issuerUrl: https://keycloak.example.test/realms/caipe   # exactly the token's iss
    networkPolicy:
      issuerEgress:                 # let the node fetch discovery + JWKS
        - to: [{ipBlock: {cidr: 192.0.2.10/32}}]
          ports: [{protocol: TCP, port: 443}]
caipe-ui:
  slimTeam:
    keysSecret: slim-team-keys      # coordinator.key + <agent-id>.key
    caSecret: {name: slim-node-ca}
    tokenUrl: https://keycloak.example.test/realms/caipe/protocol/openid-connect/token
    profiles: {a2a-remote-example: reviewer}
    identities:
      a2a-remote-example: {did: "did:key:z6Mk...", cid: "<approved-directory-cid>"}
```

What it renders:

| Resource | Notes |
|---|---|
| `<release>-slim-node` Deployment, Service, ConfigMap | Pinned image digest; `Recreate`; TCP probes |
| NetworkPolicy | Ingress only from `caipe-ui` pods; egress to DNS and `issuerEgress` |
| `<release>-keycloak-slim-team` Secret | Client secret; generated once, kept on uninstall |
| `caipe-ui` sidecars | `slim-team-worker` and `slim-team-broker`; non-root, read-only root, memory volumes |

The render fails if a required value is missing or the token or issuer URL is not HTTPS.
Bring your own client secret with `keycloak.slimTeamClient.secretRef` and `caipe-ui.slimTeam.clientSecret.name`.

## Run with Compose (development)

```bash
deploy/agentbridge-slim/compose/dev-certs.sh
cd deploy/agentbridge-slim
uv run python provision_identity.py --keys-dir compose/keys coordinator
uv run python provision_identity.py --keys-dir compose/keys --cid <approved-directory-cid> a2a-remote-example
cd ../..
docker compose -f docker-compose.yaml -f deploy/agentbridge-slim/compose.slim-team.yaml \
  --profile slim-team --profile caipe-ui-prod --profile rbac up -d
```

- Set `SLIM_TEAM_CLIENT_SECRET`, `SLIM_TEAM_PROFILES` and `SLIM_TEAM_IDENTITIES` in `.env` first (see `.env.example`).
- On Linux, make the keys readable by the worker: `sudo chown -R 65532 deploy/agentbridge-slim/compose/keys`.
- Keycloak is plain HTTP inside Compose, so the token URL is allowed over HTTP there only.
- A small forwarder gives the node a loopback issuer URL, which `slim` accepts without HTTPS. Tokens must carry the same `iss`.
- `compose/certs/` and `compose/keys/` are gitignored. Never reuse them outside your machine.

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
