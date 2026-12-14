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

## Turn channel corrections into prompt suggestions

In **Admin → Integrations → Slack**, edit the channel's agent route. Choose a
service account and enable **Draft suggestions from written Slack corrections**.
The setting starts off. Tell channel members that written corrections will be
visible to the agent owner.

- Anyone in the thread can use **👎 → Wrong answer** and enter a correction.
  Other written negative feedback also qualifies. Regeneration is independent.
- Alternatively, reply with `@bot correction: Include the units in the answer`.
  The bot looks for its most recent earlier answer with feedback buttons in
  that thread. Use the button on the exact answer if Slack history is unavailable.
- CAIPE saves the feedback, checks the channel and service account, and queues
  a private suggestion. A rating alone, a DM, and ordinary replies do not queue
  suggestions. A service account cannot approve changes.

The individual agent owner receives an in-app notification by default. Open it
or choose **Agents → Prompt suggestions**. Notification settings control
delivery. Other channels require an enabled delivery adapter and user opt-in.
The notice omits the correction, prompt and conversation.

Review the feedback and edit the proposed instruction. If the model cannot
produce a useful draft, write one or dismiss the feedback. Confirm a channel
change to append guidance only for that agent and channel. With
[Platform MCP](../features/platform-mcp.md) enabled, **Propose global change**
opens a separate prompt diff for explicit approval across all uses of the agent.

### Operating requirements

- Use MongoDB-backed routes with an active service account, an exact workspace
  and channel grant, and matching `KEYCLOAK_BOT_CLIENT_ID` credentials for
  the bot and BFF. Only conversations created by that service account qualify.
- After a bot restart or cache miss, threaded mentions with RBAC enabled use
  the stored conversation to select the original agent. If the bot cannot
  read MongoDB, its own credentials can request the agent ID from
  `POST /api/integrations/slack/thread-owner`. The bot still checks the
  current channel route and permissions before running the agent.
- Set **Platform LLM** to select the drafting model. Without a selection, CAIPE
  uses the first registered model or the platform default. Drafting sends the
  screened correction to the stateless assistant without tools or thread history.
  Avoid including sensitive data. Suggestions expire after 30 days. Existing
  feedback and notification retention policies apply independently.
- Approved channel guidance accompanies new Slack user messages. It cannot grant
  permissions. Route admins can clear it in the editor. Disabling intake keeps
  approved guidance. Replacing the service account removes it. Other replicas
  pick up the change on cache refresh, and earlier turns retain their history.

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
