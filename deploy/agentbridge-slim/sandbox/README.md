# Sandbox teammate (operator reference)

Runs a CLI coding agent, Claude Code or Codex, as an Agent Team teammate in a
locked-down container. CAIPE does not start these; operators do. Feature spec:
`docs/docs/specs/2026-12-14-agent-team-sandbox-teammates/spec.md`.

```mermaid
flowchart LR
  W[Team worker<br/>coordinator DID] -- "delegate, signed" --> N[(SLIM node)]
  N --> T[Sandbox teammate<br/>agentbridge register]
  T --> C[CLI agent<br/>no tools]
  C --> G[Model gateway]
  F[firewall.sh<br/>namespace owner] -. "allow: SLIM node, gateway" .- T
```

| File | Purpose |
|---|---|
| `Dockerfile` | Team worker image + the CLI binary from your own image |
| `landlock_exec.py` | Entrypoint: Landlock allows TCP connect only to `LANDLOCK_TCP_PORTS`, denies bind |
| `confinement_check.py` | Refuses to start unless non-root, `no_new_privs`, bind denied, and other ports and addresses unreachable |
| `start-teammate.sh` | Writes the CLI's tool restrictions, runs the check, then `agentbridge register` |
| `codex-config.toml` | Codex with every tool off; the model gateway filled in at start |
| `firewall.sh` | Runs in the network namespace owner; drops all egress except `ALLOW` |

## What confines a teammate

- **Who may send work**: `SLIM_MEMBER_DIDS` = the coordinator DID only. Other senders are refused at the session handshake.
- **Tools**:
  - Claude Code gets a deny list (shell, edit, write, web, sub-agents, secret paths).
  - Codex runs with shell, exec, browser, plugins and agents off.
- **Network**:
  - Landlock limits ports (443, SLIM node port) and denies listening.
  - `firewall.sh` limits addresses to the SLIM node and the model gateway.
- **Container**: non-root `65532`, read-only root, `cap_drop: [ALL]`, `no-new-privileges`, tmpfs for `/tmp`, `$HOME`, `/work`.
- **Credentials**:
  - a gateway key issued for sandbox teammates (`MODEL_GATEWAY_API_KEY`), never a person's;
  - the teammate's own SLIM key, mounted read-only.

## Configuration

| Variable | Meaning |
|---|---|
| `TEAMMATE_TOOL` | `claude-code` or `codex` |
| `TEAMMATE_LISTENER` | Listener name; must equal `sandbox.listener` in the binding |
| `SLIM_ENDPOINT`, `SLIM_TLS_CA`, `SLIM_AUTH_TOKEN_FILE` | SLIM node, CA and a node token (its own Keycloak client) |
| `SLIM_MEMBER_DIDS` | The team coordinator DID |
| `POLIS_AUTH` | `did` |
| `LANDLOCK_TCP_PORTS` | e.g. `443 46357` |
| `MODEL_GATEWAY_URL`, `MODEL`, `MODEL_GATEWAY_API_KEY` | Model gateway, model name, key |
| `CODEX_HOME` | Codex only, e.g. `/home/teammate/.codex` |

Mount the teammate key at `/run/teammate/teammate.key`.

## Register it with CAIPE

1. `uv run python ../provision_identity.py --keys-dir ./keys --cid <approved CID> a2a-remote-example-risk`. Mount the key into the sandbox only, not the worker.
2. Add the printed binding with a `sandbox` entry to `CAIPE_SLIM_TEAM_IDENTITIES`:

   ```json
   {"a2a-remote-example-risk": {"did": "did:key:z6Mk…", "cid": "<approved CID>",
     "sandbox": {"tool": "claude-code", "listener": "example-risk"}}}
   ```

3. Map the agent to its role in `CAIPE_SLIM_TEAM_PROFILES` as usual.
4. Turn on **Admin → Platform defaults → Sandbox teammates**.

## Compose sketch

```yaml
services:
  sandbox-net-risk:          # owns the namespace; the only container with NET_ADMIN
    image: alpine:3.22
    cap_add: [NET_ADMIN]
    environment: { ALLOW: "slim-node:46357 gateway.example.test:443" }
    volumes: ["./sandbox/firewall.sh:/firewall.sh:ro"]
    command: ["/bin/sh", "-c", "apk add --no-cache iptables ip6tables && exec /bin/sh /firewall.sh"]
    healthcheck: { test: ["CMD", "test", "-f", "/tmp/firewall-ready"], interval: 3s, retries: 40 }
  sandbox-risk:
    image: example/sandbox-teammate:claude
    network_mode: service:sandbox-net-risk
    user: "65532:65532"
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    tmpfs: ["/tmp:uid=65532,mode=0700", "/home/teammate:uid=65532,mode=0700", "/work:uid=65532,mode=0700"]
    environment:
      HOME: /home/teammate
      TEAMMATE_TOOL: claude-code
      TEAMMATE_LISTENER: example-risk
      POLIS_AUTH: did
      SLIM_MEMBER_DIDS: <coordinator DID>
      LANDLOCK_TCP_PORTS: "443 46357"
    depends_on: { sandbox-net-risk: { condition: service_healthy } }
```

The kernel needs Landlock ABI 4 or later (Linux 6.7+) and x86_64; Docker's default seccomp profile allows the Landlock calls.
