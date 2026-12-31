# 🧠 Jira MCP Server

## Setup MCP Server in Streamable HTTP Mode
- Setup UV

```bash
# On macOS and Linux.
curl -LsSf https://astral.sh/uv/install.sh | sh
```
- uv venv
```bash
uv venv && source .venv/bin/activate
```
- uv sync
```bash
uv sync
```
- Copy .env.example to .env
- Setup .env
```bash
ATLASSIAN_TOKEN=
ATLASSIAN_API_URL=
ATLASSIAN_EMAIL=
MCP_MODE=http
MCP_HOST=0.0.0.0
MCP_PORT=18000
```

```bash
set -a; source .env; set +a && uv run python server.py
```

## Three registrations on one HTTPS service

Point separate AgentGateway routes at the same Jira MCP service. Check each
route with `get_current_user_account_id` and confirm the expected account.

| Registration | Credential bindings | Jira authentication |
|---|---|---|
| Static | None | Basic with `ATLASSIAN_EMAIL` and `ATLASSIAN_TOKEN` |
| Per caller | Connected app on `X-CAIPE-Provider-Token` | OAuth bearer token |
| Shared | Two **Saved secret** bindings with **Custom header** | Basic with the supplied pair |

For the shared registration, bind the account email to `X-Jira-Email` and its
raw API token to `X-Jira-API-Token`. Use a custom registration so the gateway
can install both header transformations. Leave `Authorization` for MCP
authentication. Exclude both custom headers from access logs.

### Transport and rollout

1. Use an HTTPS `ATLASSIAN_API_URL`. For native TLS on the MCP listener, set
   `MCP_MODE=http` and mount a matching PEM certificate chain and private key
   at `MCP_TLS_CERT_FILE` and `MCP_TLS_KEY_FILE`. Configure health checks and
   all three upstream targets for HTTPS when switching the listener to TLS.
2. Give AgentGateway a trusted chain for the service hostname. For a private
   CA on the shared route, set `AGENTGATEWAY_JIRA_CA_FILE` on the config bridge
   to the CA file path **inside AgentGateway**. Configure trust for the other
   two routes in the gateway trust store or their backend TLS policies.
3. Use verified HTTPS from the UI backend and Dynamic Agents to the gateway
   or direct MCP endpoint. Enable `USE_IMPERSONATION_TOKENS=true` in Dynamic
   Agents and use HTTPS for `CREDENTIAL_API_URL`. Install the CA in each client.
4. Roll out the config bridge, MCP, Dynamic Agents and UI backend before
   enabling the shared registration. Existing static and OAuth registrations
   can continue without the shared bindings.

A missing, blank or duplicate half fails the request. Failed secret lookups
disable that connection for the call. The client validates credentials before
reading field metadata and partitions the one-hour cache by site and identity.
Failed refreshes discard the affected entry.

### Two Jira sites on one HTTPS service

Shared requests use `ATLASSIAN_API_URL` unless a trusted route selects another
approved site. List the approved sites on the Jira MCP service as a JSON map of
alias to HTTPS origin. An alias uses only letters, digits, `-` and `_`:

```bash
JIRA_SITE_URLS='{"primary": "https://primary.example.com", "secondary": "https://secondary.example.org"}'
```

Then set `X-Jira-Site` on each route in an AgentGateway configuration that you
manage. Both routes use the same MCP endpoint:

```yaml
routes:
- matches: [{ path: { pathPrefix: /mcp/jira-primary } }]
  policies:
    # Keep the JWT and authorization policies of your other MCP routes here.
    transformations:
      request:
        set:
          # A quoted constant overwrites any value sent by the caller.
          x-jira-site: '"primary"'
          x-jira-email: 'default(request.headers["x-jira-email"], "")'
          x-jira-api-token: 'default(request.headers["x-jira-api-token"], "")'
  backends:
  - mcp:
      targets:
      - name: jira-primary
        mcp: { host: https://mcp-jira.example.com/mcp }
- matches: [{ path: { pathPrefix: /mcp/jira-secondary } }]
  policies:
    transformations:
      request:
        set:
          x-jira-site: '"secondary"'
          x-jira-email: 'default(request.headers["x-jira-email"], "")'
          x-jira-api-token: 'default(request.headers["x-jira-api-token"], "")'
  backends:
  - mcp:
      targets:
      - name: jira-secondary
        mcp: { host: https://mcp-jira.example.com/mcp }
# Strip the header on every other route to this service.
- matches: [{ path: { pathPrefix: /mcp/jira } }]
  policies:
    transformations:
      request:
        remove: [x-jira-site]
  backends:
  - mcp:
      targets:
      - name: jira
        mcp: { host: https://mcp-jira.example.com/mcp }
```

- To check the overwrite, send `X-Jira-Site: secondary` to `/mcp/jira-primary`.
  The result and its `browse_url` must still come from the primary site.
- The selector needs both shared credential headers. It fails with static or
  OAuth credentials, so it cannot redirect them. OAuth site selection still
  uses `ATLASSIAN_OAUTH_CLOUD_ID`.
- A blank, duplicate or unknown alias fails before Jira is contacted. So does
  a map with a repeated or invalid alias, or any entry that is not a plain HTTPS
  origin.
- Routes rendered by the config bridge neither set nor strip this header. Leave
  `JIRA_SITE_URLS` unset on a service that they reach, or strip the header in
  front of them. Otherwise a caller can choose among the approved sites.

## Jira Cloud Rich Text

The `add_comment`, `add_internal_comment`, and `update_comment` tools support
both backward-compatible plain text and native
[Atlassian Document Format (ADF)](https://developer.atlassian.com/cloud/jira/platform/apis/document/structure/)
for Jira Cloud rich comments and internal notes.

- Use `body_format: "text"` (the default) with a string body. Existing callers
  continue to produce the same single-paragraph comment payload.
- Use `body_format: "adf"` with a complete ADF document to preserve headings,
  bold text, links, lists, code blocks, tables, and other Jira-native formatting.
- Use `visibility` with either a Jira role or group when the comment must be
  restricted, for example `{"type": "role", "value": "Administrators"}`.

Example rich-comment tool arguments:

```json
{
  "issue_key": "PROJ-123",
  "body_format": "adf",
  "visibility": {
    "type": "role",
    "value": "Administrators"
  },
  "body": {
    "type": "doc",
    "version": 1,
    "content": [
      {
        "type": "heading",
        "attrs": {"level": 2},
        "content": [{"type": "text", "text": "Analysis"}]
      },
      {
        "type": "paragraph",
        "content": [
          {"type": "text", "text": "Related issue: "},
          {
            "type": "text",
            "text": "PROJ-122",
            "marks": [
              {
                "type": "link",
                "attrs": {"href": "https://example.atlassian.net/browse/PROJ-122"}
              }
            ]
          }
        ]
      }
    ]
  }
}
```

The server validates the ADF document root before sending it to Jira REST API
v3. Jira performs the authoritative validation of nested ADF nodes and marks.

Issue descriptions support the same native format:

- `create_issue` accepts a string with `description_format: "text"` (default),
  or a complete ADF document with `description_format: "adf"`.
- Each `batch_create_issues` item accepts the same `description` and
  `description_format` fields. A valid ADF object is also auto-detected for
  compatibility with existing batch payloads.
- `update_issue` accepts either plain text or a valid ADF document in its
  `description` field and preserves native ADF without stringifying it.

Example rich-description arguments for `create_issue`:

```json
{
  "project_key": "PROJ",
  "summary": "Document the recovery procedure",
  "description_format": "adf",
  "description": {
    "type": "doc",
    "version": 1,
    "content": [
      {
        "type": "heading",
        "attrs": {"level": 2},
        "content": [{"type": "text", "text": "Recovery procedure"}]
      }
    ]
  }
}
```

## MCP Inspector Tool

The **MCP Inspector** is a utility for inspecting and debugging MCP servers. It provides a visual interface to explore generated tools, models, and APIs.

### Installation

To install the MCP Inspector, use the following command:

```bash
npx @modelcontextprotocol/inspector
```

### Usage

Run the inspector in your project directory to analyze the generated MCP server:

```bash
npx @modelcontextprotocol/inspector
```

This will launch a web-based interface where you can:

- Explore available tools and their operations
- Inspect generated models and their schemas
- Test API endpoints directly from the interface

For more details, visit the [MCP Inspector Documentation](https://modelcontextprotocol.io/legacy/tools/inspector).

## 📚 Additional References

- [OpenAPI MCP Codegen](https://github.com/cnoe-io/openapi-mcp-codegen)
