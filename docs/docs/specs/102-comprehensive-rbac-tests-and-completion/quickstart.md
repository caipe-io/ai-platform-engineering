# Quickstart: Comprehensive RBAC Tests

**Spec**: [`spec.md`](./spec.md) | **Plan**: [`plan.md`](./plan.md)

This is the developer-facing usage doc for the new `make test-rbac` target and the `tests/rbac/` test infrastructure introduced by this spec. It exists so a new contributor can run, debug, and extend the RBAC test suite without reading the spec end-to-end.

---

## TL;DR

The suite uses the disposable `caipe-rbac-e2e` Compose project and removes its volumes after the run. Bring your development stack down first with `docker compose down` using its usual project and Compose file. This frees the shared container names and host ports and preserves the development volumes.

```bash
RBAC_E2E=1 make test-rbac
```

Runs Jest BFF tests + pytest middleware tests + Playwright E2E suite against a real Keycloak. Should take ≤ 10 minutes locally on M-series Mac.

---

## Prerequisites

| Tool | Version | Why |
|---|---|---|
| Docker / Docker Desktop | latest | Runs Keycloak, MongoDB, OpenFGA, the UI, Dynamic Agents, and RAG. |
| Node.js | 24.22.1 | Jest + Playwright + UI dev. |
| Python | 3.11+ (3.13 in Docker) | pytest. |
| `uv` | latest | Python virtualenv management. |
| `kcadm` | comes with Keycloak image | Used by `init-idp.sh` to seed the realm; you do not invoke it directly. |

The E2E lane combines `docker-compose.dev.yaml` with `tests/rbac/e2e/compose.yaml`. The override makes UI startup wait for the token-exchange seed and uses Docker-internal Keycloak discovery. The Makefile supplies the E2E settings in `E2E_COMPOSE_ENV`.

---

## E2E ports

Keycloak's `caipe-ui` client requires the UI on host port `3000` for the `http://localhost:3000/*` redirect URI in `deploy/keycloak/realm-config.json`. MongoDB uses port `28017` so a host-side MongoDB can keep port `27017`.

| Service           | Container port | Dev host port | E2E host port | Why this port? |
|-------------------|----------------|---------------|---------------|----------------|
| `caipe-ui`        | 3000           | 3000          | **3000**      | IdP-pinned. Never remap. |
| `caipe-mongodb`   | 27017          | 27017         | 28017         | Avoid colliding with a host-side MongoDB on `27017`. |
| `keycloak`        | 7080 / 7443    | 7080 / 7443   | 7080 / 7443   | E2E uses its own Keycloak database. |
| `dynamic-agents`  | 8001           | 8100          | 8100          | Standard port. |
| `rag-server`      | 9446           | 9446          | 9446          | Standard port. |

### Env-var contract (what `E2E_COMPOSE_ENV` activates)

| Env var                       | Dev default | E2E value                                         | Effect when set |
|-------------------------------|-------------|---------------------------------------------------|-----------------|
| `E2E_RUN`                     | `false`     | `true`                                            | Enables Playwright-only fixtures in the UI (`ui/src/lib/test-fixtures.ts`). |
| `MONGODB_HOST_PORT`           | `27017`     | `28017`                                           | Host port published by `caipe-mongodb`. |
| `RBAC_FALLBACK_FILE`          | `/dev/null` | `$(CURDIR)/deploy/keycloak/realm-config-extras.json` | Host file bind-mounted into Dynamic Agents and RAG at `/etc/keycloak/realm-config-extras.json`. |
| `RBAC_FALLBACK_CONFIG_PATH`   | `""` (empty)| `/etc/keycloak/realm-config-extras.json`          | Tells the in-container helper *which* file to read for the PDP-unavailable fallback. Empty = feature off. |

---

## First-time setup

```bash
# Repo root
cd /Users/<you>/.../ai-platform-engineering

# Python venv (only needed once)
uv venv --python python3.13 --clear .venv
uv sync

# UI deps (only needed once)
cd ui && npm ci && cd ..

# Pre-pull Keycloak image so the first test run is faster
docker pull quay.io/keycloak/keycloak:25.0
```

---

## Daily usage

### Run everything
```bash
RBAC_E2E=1 make test-rbac
```

CI runs this command with the `rbac,caipe-ui,caipe-mongodb,dynamic-agents,rag` profiles. The command seeds the test realm, runs the three test layers, and removes the test project's containers and volumes. On failure, `make test-rbac-logs` saves container status and logs to `test-results/docker-logs/` before teardown. These profiles run without external bot or MCP credentials.

### Run only one layer
```bash
make test-rbac-jest      # ~2 min  - BFF unit tests
make test-rbac-pytest    # ~3 min  - middleware tests + integration with stub MCP
make test-rbac-e2e       # ~4 min  - Playwright against full compose stack
```

`make test-rbac-e2e` reads the Slack workspace alias from the UI container. When running Playwright directly, set `SLACK_WORKSPACE_ALIAS` to match the UI if it uses a custom alias.

### Run one user story (e.g., Story 4 — RAG)
```bash
make test-rbac-e2e -- --grep "User Story 4"
```

Equivalent for Jest: `make test-rbac-jest -- --testNamePattern "User Story 4"`.

### Bring up the e2e stack without running tests (debugging)
```bash
make test-rbac-up

# Check the realm discovery endpoint
curl -fs http://localhost:7080/realms/caipe/.well-known/openid-configuration
# UI: http://localhost:3000
# Keycloak admin: http://localhost:7080/admin (master / admin)
# Mongo: mongodb://localhost:28017
```

When finished, run `make test-rbac-down` to remove the disposable stack and its test volumes.

### Mint a persona token by hand

`make test-rbac-up` creates the persona users (`node tests/rbac/fixtures/seed-personas.mts`) after Keycloak is healthy and before `caipe-ui` starts, because the UI creates a Keycloak user for each `BOOTSTRAP_ADMIN_EMAILS` entry that has none. The Playwright global setup re-runs the same idempotent step.

If seeding reports an email conflict for `alice@example.com`, verify the URL and realm point to the disposable test stack. Leave the existing account intact. For a conflict inside the disposable project, run `make test-rbac-down` and `make test-rbac-up` to start with a clean test database. If the conflict is in a shared realm, use the isolated local test stack.

```bash
# After the compose stack is up and personas exist
python -c "from tests.rbac.fixtures.keycloak import get_persona_token; \
           print(get_persona_token('alice_admin').access_token)"
# Then:
curl -H "Authorization: Bearer <token>" http://localhost:3000/api/admin/users
```

---

## How to add a new protected route

This spec's whole point is to make adding a new gate a small, mechanical change. Here is the recipe.

### Step 1 — Write the route with the gate
**TypeScript (BFF)**:
```typescript
import { withAuth, requireRbacPermission } from '@/lib/api-middleware';

export async function GET(request: NextRequest) {
  return withAuth(request, async (req, user, session) => {
    await requireRbacPermission(session, 'mcp_server', 'read');
    // ... handler ...
  });
}
```

**Python (FastAPI service)**:
```python
from fastapi import Depends
from ai_platform_engineering.utils.auth.keycloak_authz import require_rbac_permission

@router.get('/something')
async def get_something(
    _ = Depends(require_rbac_permission('rag', 'retrieve')),
):
    ...
```

### Step 2 — Add a row to `tests/rbac-matrix.yaml`
```yaml
- id: my-new-route
  surface: ui_bff               # or rag, supervisor, etc
  method: GET
  path: /api/whatever
  resource: mcp_server
  scope: read
  expectations:
    alice_admin:           { status: 200 }
    bob_chat_user:         { status: 403, reason: DENY_NO_CAPABILITY }
    carol_kb_ingestor:     { status: 403, reason: DENY_NO_CAPABILITY }
    dave_no_role:          { status: 403, reason: DENY_NO_CAPABILITY }
    eve_dynamic_agent_user:{ status: 403, reason: DENY_NO_CAPABILITY }
    frank_service_account: { status: 403, reason: DENY_NO_CAPABILITY }
```

### Step 3 — Verify the resource exists in `deploy/keycloak/realm-config.json`
If it doesn't, add it:
```json
{
  "name": "mcp_server",
  "scopes": [{ "name": "read" }, { "name": "manage" }]
}
```

### Step 4 — Run `make test-rbac`
The parameterised test in `tests/rbac/unit/{ts,py}/` automatically picks up your new entry. No new test code required for the standard allow/deny matrix.

For non-trivial logic (custom filtering, special headers, multipart), add a hand-written test file alongside the matrix-driven ones.

---

## Failure modes — how to debug

| Symptom | Likely cause | Fix |
|---|---|---|
| `make test-rbac` fails immediately with "validate-rbac-matrix.py: route X not in matrix" | You added `requireRbacPermission` to a route but didn't add the matrix entry. | Add the matrix entry per Step 2 above. |
| `make test-rbac` fails with "validate-realm-config.py: resource X scope Y not in realm-config.json" | The seed realm lacks the `(resource, scope)` pair. | Add it to `deploy/keycloak/realm-config.json`, then recreate the test stack with `make test-rbac-down && make test-rbac-up`. |
| Persona token mint fails with 401 | Keycloak seeding is incomplete or failed. | Run `make test-rbac-logs` and check the Keycloak logs. Re-run `make test-rbac-up`. |
| Playwright cannot reach the UI | The UI or one of its dependencies failed to start. | Run `make test-rbac-logs` and check the service status and logs. |
| Tests hang on Keycloak `/health/ready` for >30s | Token-exchange feature flag broke compose startup. | Check `KC_FEATURES` env in `deploy/keycloak/docker-compose.yml`; should include `token-exchange`. |
| `permissionDecisionCache` returns stale allow after a role change | Expected — TTL is 60s. Wait it out, or restart the BFF. | Out of scope to fix; can be flushed in tests via `clearPersonaCache()` + container restart. |
| Audit log assertion fails with "no document for (user, route)" | Audit-log Mongo write failed silently per FR-007. | Run `make test-rbac-logs` and check MongoDB and BFF logs for audit failures. |

---

## How CI runs this

`.github/workflows/test-rbac.yaml` (NEW in Phase 5) runs:

```yaml
jobs:
  rbac:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: '24.22.1' }
      - uses: astral-sh/setup-uv@v4
      - run: COMPOSE_PROFILES="rbac,caipe-ui,caipe-mongodb,dynamic-agents,rag" docker compose -f docker-compose.dev.yaml pull
      - run: RBAC_E2E=1 make test-rbac
      - if: failure()
        uses: actions/upload-artifact@v4
        with:
          name: rbac-failure-logs
          path: |
            docker-compose-logs/
            tests/rbac/e2e/test-results/
```

Time budget per SC-008: total `make test-rbac` ≤ 12 min in CI.

---

## How to extend the persona set

If your story needs a seventh persona such as `gina_kb_admin`, update the helpers, matrix, and applicable test projects together.

1. In both `tests/rbac/fixtures/keycloak.py` and `tests/rbac/fixtures/keycloak.ts`, add the name to `PersonaName` and `PERSONAS`. The seed fixture derives a Keycloak user from the TypeScript list for each user persona.
2. Add an expectation for the persona to every entry in `tests/rbac/rbac-matrix.yaml`.
3. For a browser persona, add its project to `tests/rbac/e2e/playwright.config.ts`.

The deliberate friction (every route entry must be updated) is by design: it forces the author of a new persona to think about every existing gate.

---

## Pointers to the spec for further reading

- Why these 6 personas? → [`spec.md`](./spec.md) §"Personas"
- Why a hybrid Keycloak+Mongo gate for RAG? → [`spec.md`](./spec.md) Story 4 + [`research.md`](./research.md) §1
- Why ContextVar for DA? → [`research.md`](./research.md) §TD-5 + [`call-sequences.md`](./call-sequences.md) Flow 4b
- What happens when Keycloak is down? → [`data-model.md`](./data-model.md) §"State transitions" + [`spec.md`](./spec.md) Edge Cases
