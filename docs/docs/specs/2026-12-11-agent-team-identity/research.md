# Research: Agent Team Identity and Admission

Sources were checked on 2026-12-11. Versions move quickly; re-check before upgrading.

## R1. Verifiable credentials (OID4VCI / OID4VP)

- **Decision**: not in this slice. Keep the admission point pluggable so a credential check can be added later behind a feature flag.
- **Rationale**:
  - Keycloak 26.8 promoted OID4VCI to **preview**: off by default, not fully supported, no backward-compatibility guarantee ([release notes](https://www.keycloak.org/docs/latest/release_notes/index.html)).
  - OID4VP, the pre-authorized code grant and the REST credential offer stay **experimental**.
  - A credential status list for revocation is not implemented as of 26.8.2.
- **Alternatives**: the AGNTCY admission demo's offline SD-JWT check. It cannot revoke instantly; OpenFGA at admission can.

## R2. Agent messaging identity

- **Decision**: one Ed25519 `did:key` per registered teammate. The private key lives in a Kubernetes Secret or a Compose secret file. AgentBridge receives it through `POLIS_AGENT_KEY` instead of deriving it from `POLIS_HUMAN_SEED`.
- **Rationale**:
  - AgentBridge accepts a per-agent key (`POLIS_AGENT_KEY`, base64 of 32 bytes) as an alternative to the seed ([crate docs](https://docs.rs/crate/agntcy-agentbridge-cli/latest)).
  - SLIM's `Jwt` app identity is a self-issued `did:key` (EdDSA, `iss` = `sub`) checked against a JWKS of trusted peer keys ([slim_config `AuthConfig`](https://docs.rs/agntcy-slim-config/latest/slim_config/auth/app_auth/enum.AuthConfig.html)). That is the allowlist mode AgentBridge's `SLIM_MEMBER_DIDS` drives.
- **Alternatives**:
  - SPIRE SVIDs: rejected for this slice; adds SPIRE to every install.
  - Seed-derived keys: rejected; one seed would reveal every agent's key.

## R3. Authentication to the SLIM node

- **Decision**: the node requires transport auth with JWTs verified against Keycloak's JWKS, restricted by audience. Clients send a Keycloak client-credentials token, refreshed before expiry.
- **Rationale**:
  - SLIM transport auth supports `BASIC`, `STATIC_JWT`, `JWT`, `SPIRE` and `OIDC`.
  - The server verifies JWTs against the issuer's JWKS and can restrict by claim ([slim-bindings README](https://github.com/agntcy/slim-bindings/blob/main/python/README.md)).
  - AgentBridge sends a bearer token from `SLIM_AUTH_TOKEN_FILE`.
- **Alternatives**: mTLS with a shared client certificate (today's behaviour), rejected because it proves nothing about which service connects.

## R4. SLIM topology

- **Decision**: one shared SLIM data-plane node per deployment; no control plane or `slimctl`.
- **Rationale**: a single node needs no routes between nodes. The control plane manages nodes, routes and connections ([controller reference](https://github.com/agntcy/docs/blob/main/docs/slim/slim-controller-reference.md)), which this slice doesn't need.
- **Alternatives**: the per-turn embedded node, rejected because it cannot serve agents outside the worker and costs startup time on every turn.

## R5. Admission authority

- **Decision**: the BFF decides admission through the existing OpenFGA adapters before it calls the worker. The worker, as group moderator, invites only the DIDs the BFF admitted.
- **Rationale**: the repo rule is "no direct OpenFGA checks outside an approved adapter". The BFF already checks `can_use` before and after a turn.
- **Alternatives**: OpenFGA calls from the Python worker, rejected because they would duplicate the adapter and need another OpenFGA credential.

## R6. Where the identity binding lives

- **Decision**: deployment config `CAIPE_SLIM_TEAM_IDENTITIES` (public DIDs + CIDs) read by the BFF; private keys only in the worker's mounted Secret.
- **Rationale**: Directory approvals are already deployment config; the binding is checked against them. The BFF never needs private keys, and no new collection, API or OpenFGA type is required (YAGNI).
- **Alternatives**: an OpenFGA `agent_identity` type (adds a registry type, manifest entry and drift tests for a value the BFF can read directly); the credential store (envelope-encrypted, but the BFF would hold keys and need a worker retrieval path).

## R7. How the BFF reaches the worker

- **Decision**: run the worker (and actor broker) as caipe-ui sidecars sharing an in-memory `emptyDir` for the Unix socket, rendered by the caipe-ui chart when `global.slimTeam.enabled` is true (named sidecars, not generic `extraContainers`, so the security context and mounts can't drift).
- **Rationale**: keeps the existing socket contract and avoids building BFF→worker network authentication.
- **Alternatives**: a separate Deployment over TCP (needs mutual auth and a NetworkPolicy); rejected for this slice.

## R8. SLIM node configuration

- **Decision**: `slim` 3.5.2 data plane, pinned by digest, with server auth `type: oidc`: `issuer_url` = the Keycloak realm, `audience: caipe-slim-node`, and a CEL policy `claims.azp == "caipe-slim-team"`. One replica, `Recreate`.
- **Rationale**: `oidc` discovers and caches the JWKS (`jwks_ttl`), so Keycloak key rotation needs no restart. The `azp` check stops any other client that can mint that audience. One replica because, without a control plane, nodes don't share routes.
- **Compose**: Keycloak is plain HTTP there, and `slim` allows a non-HTTPS issuer only on loopback. A forwarder in the node's network namespace maps `localhost:7080` to Keycloak, matching Keycloak's `iss`.
- **Alternatives**: `type: jwt` with a static key (breaks on rotation); shared-secret auth (no per-client identity); a second replica (split groups without the control plane).
