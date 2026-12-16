# Slack Bot Integration

The CAIPE Slack bot brings dynamic-agent chat into Slack channels and DMs.

## Architecture

```mermaid
flowchart LR
  U[Slack user] --> S[Slack API]
  S --> B[Slack bot]
  B --> UI[CAIPE UI/BFF]
  UI --> DA[Dynamic Agents]
  DA --> MCP[MCP tools]
  B --> M[(MongoDB)]
```

The bot calls the UI/BFF through `CAIPE_API_URL`. The BFF enforces access,
creates or resumes conversations, and streams responses through Dynamic Agents.

With RBAC enabled, the bot selects the route's execution identity before asking
the BFF to authorize a channel invocation. The BFF checks the channel's agent
assignment and the selected identity's permission to use the agent. A route can
run as the linked Slack user or its configured service account. Reading channel
grants through the integration API requires a separate CAIPE channel read
permission. For thread replies, the bot restores the stored agent before
selecting the route's execution identity. Routes that match the sender can
supply a service account.

Set `SLACK_MESSAGING_INTERNAL_TOKEN` to the same randomly generated token in
the bot and BFF runtime secrets. Use at least 32 random bytes encoded as hex
or unpadded base64url. The bot sends this credential only to its BFF for
invocation authorization and thread lookup. Deploy the BFF and bot versions
that support this flow together.

## Core Features

An independent, deployment-level Harness Gateway switch is available for durable
Engine run admission and event replay. See [Bot Harness Gateway transport](./bot-harness-gateway.md).

- Channel and DM routing to configured dynamic-agent IDs
- Thread-aware follow-ups with bounded Slack thread context
- MongoDB-backed route, team, and link metadata
- Human-in-the-loop forms rendered as Slack blocks
- Feedback actions and audit events
- Optional service-account authentication for BFF calls
- Just-in-time Keycloak user creation for Slack users when enabled

## DM Commands

The bot registers these slash commands. With the default prefix `caipe`, they
are:

| Command | Purpose |
|---|---|
| `/caipe-list` | Show the agents you can use. |
| `/caipe-use <agent>` | Route this DM to a specific agent until you change it or the bot restarts. |
| `/caipe-use default` | Clear your saved Slack default; in a DM, also clear the active override. |
| `/caipe-effort <low\|medium\|high\|max>` | Set reasoning effort for your next DM message and that chat. |
| `/caipe-help` | Show the command reference. |

All commands only work in a direct message with the bot. The exception is
`/caipe-use default`, which can be run anywhere. Command replies are
ephemeral.

The prefix is the lowercased value of `SLACK_INTEGRATION_APP_NAME`, falling
back to `APP_NAME`, then `caipe`. For example, `APP_NAME=Forge` registers
`/forge-list`, `/forge-use`, `/forge-effort`, and `/forge-help`. The commands
defined in your Slack app configuration must use the same prefix.

## Required Slack Scopes

| Scope | Purpose |
|---|---|
| `app_mentions:read` | Detect mentions |
| `channels:history`, `groups:history`, `im:history`, `mpim:history` | Read messages where the bot participates |
| `channels:read`, `groups:read`, `im:read` | Resolve channel and DM metadata |
| `chat:write` | Post replies |
| `reactions:write` | Add feedback/status reactions |

## Optional Slack Scopes

| Scope | Purpose |
|---|---|
| `files:read` | Read files attached to messages. Without it, the bot continues with the message text and tells the user that it could not access the attachment. |

## Important Environment Variables

| Variable | Purpose |
|---|---|
| `CAIPE_API_URL` | UI/BFF base URL |
| `SLACK_BOT_MODE` | `socket` or `http` |
| `SLACK_AGENT_ROUTES_MODE` | `db_prefer`, `config`, or `db_only` |
| `SLACK_DEFAULT_TEAM_SLUG` | Team used for auto-assignment |
| `SLACK_DEFAULT_AGENT_ID` | Dynamic-agent ID used for auto-assignment |
| `MONGODB_URI` | Route/link/team metadata storage |
| `MONGODB_DATABASE` | MongoDB database name |
| `SLACK_JIT_CREATE_USER` | Enable Keycloak user creation for Slack-only users |

Sensitive Slack and OAuth values belong in Kubernetes Secrets or ExternalSecrets.

## Helm

```yaml
tags:
  slack-bot: true

slack-bot:
  config:
    CAIPE_API_URL: http://ai-platform-engineering-caipe-ui:3000
    SLACK_AGENT_ROUTES_MODE: db_prefer
    SLACK_DEFAULT_AGENT_ID: platform-engineer
  existingSecret: slack-bot-secrets
```

See the [slack-bot chart reference](../installation/helm-charts/ai-platform-engineering/slack-bot.md)
for chart values.
