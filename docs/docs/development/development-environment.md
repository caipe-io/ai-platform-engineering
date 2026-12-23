# Development Environment

Use Docker Compose for full-stack local development and run focused services
directly when iterating on one component.

## Check your local setup

After cloning the repository, open a terminal at its root, where the `Makefile` lives. With Make and Bash installed, run this before installing dependencies or starting services.

```bash
make doctor
```

The command checks the tools on your development machine and whether the Docker daemon in your current context responds. It does not start CAIPE, install software, or test a deployed environment. It checks only whether `.env` exists and keeps your Git identity private.

### Read the results

- **OK** means the check passed.
- **FAIL** includes a suggested fix. The command runs the remaining checks and exits with a nonzero status if any failed.
- **WARN** flags optional setup. Warnings alone leave the exit status at zero.

The command runs every section. Focus on the ones relevant to your change. For example, you can edit and build the docs with Node.js and npm even if the Docker check fails.

| If you're working on | What the command checks | What to try if it fails |
| --- | --- | --- |
| Any contribution | Git and the `user.name` and `user.email` settings used by `git commit -s` | Configure your own name and email in Git before signing off. |
| Python services | uv and an installed Python matching `requires-python` in `pyproject.toml` | Install [uv](https://docs.astral.sh/uv/getting-started/installation/) and run the suggested `uv python install` command. |
| UI or docs | Node.js in the major version pinned by `.nvmrc`, at or above the pinned version, and npm | If you use nvm, run `nvm install` and `nvm use` at the repository root. |
| Local stack | Docker CLI, daemon access, Compose plugin, and presence of `.env` | Start Docker, check your Docker context, and follow the [Compose setup guide](../getting-started/docker-compose/setup.md#configure) if `.env` is missing. |
| Helm charts | Availability of Helm, helm-docs, and yq | Run `make check-helm-docs` or `make check-yq` for installation instructions. |

For example, a fresh clone with all tools installed can show the following warning.

```text
WARN  .env missing — For Compose, copy .env.example to .env and configure it locally.

Failures 0 | Warnings 1
```

Rerun `make doctor` after making changes. If you still need help, share the failing check and what you tried in the [CAIPE Slack channel](https://cloud-native.slack.com/archives/C08N0AKR52S). Keep credentials and `.env` contents private.

## Common Stack

```bash
COMPOSE_PROFILES=caipe-ui,dynamic-agents,caipe-mongodb,mcp-netutils docker compose -f docker-compose.dev.yaml up
```

Open:

```text
http://localhost:3000
```

## UI

```bash
cd ui
npm install
npm run dev
```

Set:

```bash
DYNAMIC_AGENTS_URL=http://localhost:8100
MONGODB_URI=mongodb://admin:changeme@localhost:27017/caipe?authSource=admin
```

## Dynamic Agents

```bash
cd ai_platform_engineering/dynamic_agents
uv run pytest
```

## MCP Servers

Packaged MCP servers live under `ai_platform_engineering/mcp/<name>/`. The
Helm chart deploys them through `mcp-*` aliases.

## Quality Gates

```bash
uv run ruff check
uv run pytest

cd ui
npm run lint
npm run build
```
