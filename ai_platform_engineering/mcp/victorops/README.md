# 🧠 Victorops_mcpapi MCP Server

This module implements the **MCP protocol bindings** for the `Victorops_mcpapi` agent.

It auto-generates MCP compliant tools or data models and server code.

The server acts as a wrapper over the agent's async call loop and translates standard input/output formats.

---

## 📄 Overview

- **Description**: victorops MCP Server
- **Version**: 0.1.0
- **Author**: Ismael Papa

---

## 📁 Module Structure

```
mcp_server/
├── mcp_victorops
│   ├── __init__.py
|   ├── server.py
│   ├── api/
│   │   ├── __init__.py
│   │   └── client.py
│   ├── models/
│   │   ├── __init__.py
│   │   └── base.py
│   ├── tools/
│       ├── __init__.py
│       ├── api_public_v1_incidents.py
│       ├── api_public_v2_user.py
│       ├── api_reporting_v2_incidents.py
│       ├── api_public_v1_chat.py
│       ├── incidentnumber_notes_notename
│       ├── incidentnumber_notes
├── pyproject.toml
└── README.md
```

---

## 🚀 Running the MCP Server

Make sure dependencies are installed and environment variables are configured. Then run:

```bash
poetry run mcp_victorops
```

Or directly with Python:

```bash
python -m .protocol_bindings.mcp_server.main
```

---

## 🌐 API Endpoints

- `POST /v1/task` — Submit a task for execution
- `GET  /v1/task/{task_id}` — Query result of a submitted task
- `GET  /v1/spec` — Get OpenAPI spec for tool ingestion

You can test with:

```bash
curl -X POST http://localhost:8000/v1/task \
  -H "Content-Type: application/json" \
  -d '{
    "input": "status of ArgoCD app",
    "agent_id": "",
    "tool_config": {}
  }'
```

---

## ⚙️ Environment Variables

| Variable             | Description                              |
|----------------------|------------------------------------------|
| `_ID`   | Agent identifier used in API requests |
| `_PORT` | Port to run the MCP server (default: 8000) |
| `VICTOROPS_ORG_SLUG` | Browser portal organization slug for single-org deployments using `VICTOROPS_API_URL`. Set it to include `incidentUrl` in incident history. |
| `VICTOROPS_ORGS` | JSON map keyed by portal organization slug for multi-org deployments. Incident history uses the slug of the organization that returned each record. |

---

## 🧰 Available Tools

The following tools are exposed by this agent via the MCP protocol. These are defined in the `tools/` directory and registered at runtime.

### Current on-call

- Calls the read-only `GET /api-public/v1/oncall/current` endpoint at request time.
- Returns only the exact `team` slug; pass `org_slug` when multiple organizations are configured.
- Optionally filters by an exact `escalation_policy` slug or name. A unique slug takes precedence, while duplicate names are rejected as ambiguous.
- Preserves VictorOps' computed `users` list, including zero or multiple users. Callers must not assume the first user is primary.
- An explicit empty `users` list means nobody is on call for that policy; a missing `onCallNow` or selected-policy `users` field is treated as malformed rather than assumed empty.
- Reports missing teams or policies, duplicate team or policy identifiers, and malformed response records as errors.
- Makes a fresh API call instead of using the five-minute schedule cache. Each process spaces calls by at least half a second to respect the endpoint's two-request-per-second limit.
- Requires external rate-limit coordination when multiple server replicas share one upstream quota.
- Use `get_api_public_v2_team_oncall_schedule` for upcoming shifts rather than the computed current users.



---

## Splunk On-Call REST alert action

The `post_victorops_alert` tool sends an alert through Splunk On-Call's REST
Endpoint integration. It accepts an `entity_id`, `routing_key`, `message_type`,
and `state_message`, with optional `entity_display_name`, `monitoring_tool`, and
`annotations` fields. `CRITICAL` triggers an incident; `ACKNOWLEDGEMENT` and
`RECOVERY` update the same entity lifecycle.

Configure the REST integration credential separately from the VictorOps data API
credentials:

- `VICTOROPS_REST_ENDPOINT_KEY`: REST Endpoint integration key.
- `VICTOROPS_REST_ENDPOINT_URL`: optional HTTPS endpoint override; defaults to
  `https://alert.victorops.com/integrations/generic/20131114/alert`.
- `VICTOROPS_ALLOWED_ROUTING_KEYS`: required comma-separated allowlist. The tool
  refuses to send when it is empty and rejects routing keys outside the list.

The endpoint key is placed in the REST URL, so keep HTTP client and application
logs from recording credential-bearing request URLs. Only use HTTPS endpoints.

---

## 🧪 Testing

To test locally:

```bash
make run-mcp
```

Or with the included MCP client:

```bash
python client/mcp_client.py
```

---

## 📚 References

- [OpenAPI MCP Codegen](https://github.com/cnoe-io/openapi-mcp-codegen)
