For database settings, the staged Redis cutover, and rollback, see [MongoDB persistence migration](MONGODB_MIGRATION.md).

# 🚀 CAIPE RAG

[![Python](https://img.shields.io/badge/python-3.14-blue?logo=python)](https://www.python.org/)
[![UV](https://img.shields.io/badge/uv-0.1%2B-blue?logo=python)](https://github.com/astral-sh/uv)
[![License](https://img.shields.io/badge/license-Apache%202.0-green)](LICENSE)

---

## Overview

- 🤖 **Intelligent Knowledge Platform** with autonomous ontology discovery and RAG-powered question answering across multiple data sources.
- 🧠 **Ontology Agent:** AI agent that automatically discovers and evaluates entity relationships from graph data using heuristics and LLM evaluation.
- 🔍 **RAG/GraphRAG Agent:** Retrieval-augmented generation system for answering questions using vector embeddings and graph traversal.
- 🌐 **Ingestion and Indexing:** Supports ingestion of URLs, as well as ingestors for AWS, Kubernetes, Backstage, and other data sources.
- 📊 **Graph Database Integration:** Uses Neo4j for both data storage and ontology relationship management.


![CAIPE RAG Demo](docs/rag_gif.gif)

## Pause a running MongoDB deployment

Once **all** RAG replicas run a version with maintenance support, open
**Knowledge Bases → Ingest → Ingestors**. Choose **Pause and drain RAG**
and confirm the effect on all ingestors. Only super administrators see or can
use these controls. The UI requires a signed-in admin session. RAG also checks
organization management access and the `team:super-admins#admin` relation.
Other users retain their existing access to the page and ingestors.
The UI calls `/api/admin/rag/maintenance`, which forwards the signed-in
user's token to `/v1/admin/maintenance`. These controls are independent
of the optional storage migration.

### Configure the admin connection

Maintenance and migration use the same RAG server URL as ingestion. They forward
the signed-in administrator's bearer token, so they require a protected connection.

- **HTTPS** — Set the UI's `RAG_SERVER_URL` to an HTTPS endpoint with a trusted
  certificate. Use the final URL directly. Both admin routes reject redirects.
- **Transparent mesh mTLS** — Verify that the UI and RAG workloads participate in
  the mesh, strict mTLS is enforced, and the RAG port is intercepted. Then set
  `RAG_ADMIN_MTLS_ORIGIN` on the UI to the exact HTTP origin, including the
  non-default port, such as `http://rag.example.test:9446`. Omit paths and
  trailing slashes. This setting records the operator's verification. It cannot
  enable or detect encryption.

Use the UI service environment in Compose or `caipe-ui.config` in Helm. Plain
HTTP, including the default Compose endpoint and localhost, returns 503 before
the UI sends any admin token unless the exact origin is verified as above.
Ordinary ingestion keeps its existing connection settings.

### Drain and resume

The shared MongoDB gate stops new mutations, command claims, scheduled reloads,
cleanup and ontology runs. Admitted work keeps its leases and can finish.
Heartbeats remain available without changing ingestor metadata. New requests
that would mutate state return HTTP 503. Direct searches and read-only graph
neighborhood queries remain available. MCP transport and tool invocation can
mix reads and writes, so they return HTTP 503 during maintenance.

Watch the writer, claimed command, datasource lease and active job counts.
They can overlap. **Drained** means all four counts are zero. Queued commands
wait for **Resume RAG writes**. Refresh after a status error. Pending jobs
with a claim deadline count until recovery completes. Confirm resume to let
all upgraded services accept new work. A stale tab cannot resume a newer pause.
Investigate stuck jobs before intervening. If manual termination is necessary,
isolate traffic, resume, terminate only confirmed abandoned jobs through the
job API and drain again. The pause survives restarts and applies to all
upgraded consumers sharing this database. It cannot stop external processes,
older binaries or an already dispatched external database operation.

A deployment pause (`RAG_WRITES_PAUSED=true`) takes precedence. Ingestors
wait for a rollout with writes enabled before registering their first
heartbeat. The admin control cannot override that pause or activate an
unverified import.

## Quick Start

```bash
# Start all services
docker compose --profile apps up
```

**Access Points:**
- Web UI: [http://localhost:9447/knowledge-bases](http://localhost:9447/knowledge-bases)
- API Docs: [http://localhost:9446/docs](http://localhost:9446/docs)
- Neo4j Browser: [http://localhost:7474](http://localhost:7474)

### Authentication

Configure environment variables for JWT authentication and OpenFGA authorization:

```bash
# UI authentication (OIDC)
OIDC_ISSUER=https://your-keycloak.com/realms/production
OIDC_CLIENT_ID=rag-ui
OIDC_CLIENT_SECRET=xxx

# Ingestor authentication (OAuth2 client credentials)
INGESTOR_OIDC_ISSUER=https://your-keycloak.com/realms/production
INGESTOR_OIDC_CLIENT_ID=rag-ingestor
INGESTOR_OIDC_CLIENT_SECRET=xxx

# Human KB authorization
OPENFGA_HTTP=http://openfga:8080
```

**Supported OIDC Providers:** Keycloak, Azure AD, Okta, AWS Cognito

RAG treats human JWTs as identity-only. KB, data-source, and tool authorization
comes from OpenFGA relationships rather than AD/OIDC groups or Keycloak realm
roles.

If you have Claude code, VS code, Cursor etc. you can connect upto the MCP server running at http://localhost:9446/mcp

**Documentation:**
- [Architecture Overview](Architecture.md) - System architecture and data flows
- [Server](server/README.md) - Core API and orchestration layer
- [Ontology Agent](agent_ontology/README.md) - Autonomous schema discovery
- [Ingestors](ingestors/README.md) - Data source integrations

## Connections

DEFAULT port configurations between components:

**Server (Port 9446):**
- Connects to Neo4j over `7687` (bolt protocol)
- Connects to MongoDB over `27017`
- Connects to Milvus over `19530`
- Proxies to agent_ontology over `8098`
- Exposes REST API

**Ontology Agent (Port 8098):**
- Connects to Neo4j over `7687`
- Connects to MongoDB over `27017`
- Proxies queries from Server

**CAIPE Agent (MCP):**
- Connects to Server over `9446` (MCP tools)

**Ingestors:**
- Connect to Server over `9446` (REST)
- Connect to MongoDB over `27017`

**Databases:**
- Neo4j Data: `7687` (bolt), `7474` (browser)
- Neo4j Ontology: `7687` (bolt) - separate database
- Milvus: `19530` (gRPC)
- MongoDB: `27017`

---

## Local Development

Start dependent services only:

```bash
docker compose --profile deps up
```

Run components individually:

```bash
# Server
cd server && uv sync && source .venv/bin/activate && python3 src/server/__main__.py

# Ontology Agent
cd agent_ontology && uv sync && source .venv/bin/activate && python3 src/agent_ontology/restapi.py
```
