---
sidebar_position: 3
---

# Webex Bot

The CAIPE Webex bot brings dynamic-agent chat into Webex spaces and direct
messages. One runtime pod can serve multiple Webex bot identities while keeping
each bot's routes and direct-message allowlist separate.

## Component Architecture

Webex independently opts into Harness Gateway run admission and event replay
through a deployment setting. See [Bot Harness Gateway transport](./bot-harness-gateway.md).

```mermaid
flowchart LR
  U[Webex user] --> W[Webex API]
  W --> A[Webex bot A]
  W --> B[Webex bot B]
  A --> R[One Webex bot runtime]
  B --> R
  R --> K[Keycloak identity and OBO]
  R --> M[(MongoDB mappings and route metadata)]
  R --> F[OpenFGA grants]
  R --> UI[CAIPE UI/BFF]
  UI --> DA[Dynamic Agents]
  DA --> AG[AgentGateway and MCP tools]
  Admin[Admin UI] --> UI
  UI --> M
  UI --> F
```

The runtime starts one Webex client for each configured bot token. Every event
retains its `bot_id` while the runtime resolves its space or direct-message route.
The runtime then calls the UI/BFF through `CAIPE_API_URL`; the BFF enforces
access, creates or resumes conversations, and streams responses through Dynamic
Agents.

## Current Multi-Bot Architecture

The component diagram above shows what communicates with what. The sequence
below shows how one inbound event keeps its bot identity through routing and
authorization. The event cannot select `bot_id`; the listener that owns the
receiving Webex token attaches its configured ID.

```mermaid
sequenceDiagram
  actor U as Webex user
  participant W as Webex
  participant L as Listener for bot_id
  participant M as MongoDB
  participant K as Keycloak
  participant F as OpenFGA
  participant B as CAIPE UI/BFF
  participant D as Dynamic Agents

  U->>W: Send message to a specific bot
  W->>L: Deliver event to that bot token
  Note over L: Attach configured bot_id

  alt Group space
    L->>M: Resolve bot + workspace + space mapping
  else Direct message
    L->>M: Resolve bot + Keycloak user route
    Note over L,M: Or inherit this bot's all_users default
  end

  L->>K: Resolve sender and mint user OBO token
  alt Group space
    L->>M: Load the single bot/space route
    L->>F: Verify bot installation -> agent grant
  else Direct message
    L->>F: Check sender access to selected agent
  end
  L->>B: Create or resume conversation with OBO token
  B->>F: Enforce sender access to selected agent
  B->>D: Stream request as the Webex sender
  D-->>B: Stream agent response
  B-->>L: Response stream
  L-->>W: Reply in originating Webex thread
  W-->>U: Show response

  U->>W: Reply in the same thread
  W->>L: Deliver thread reply to the same bot
  Note over L: Reuse bot route and thread conversation
```

For a group space, the durable route identity is
`(bot_id, workspace_id, space_id)`; changing `agent_id` updates that route. For
a direct message, the durable route identity is `(bot_id, Keycloak user ID)`.
The two bots may therefore use different agents and policies in the same
physical Webex space or for the same deployment user.

## Features

- Direct-message and group-space support
- Multiple Webex bot identities in one runtime pod
- Bot-specific space mappings, agent routes, and direct-message routes
- Thread-aware follow-ups with bounded Webex thread context
- MongoDB-backed route, team, and link metadata
- Adaptive Cards for structured responses, HITL forms, and feedback
- Written thread corrections and private agent-owner review
- Optional service-account authentication for BFF calls

## Configure Multiple Bots

Define each bot once in `webex-bot.bots`. The runtime starts the configured bot
clients and exposes a token-free catalog, policy, and space-discovery API to the
UI. The UI does not receive bot tokens and does not maintain a second catalog.

Each entry has a stable `id`, display `name`, `tokenEnv`, and independent policy
for group spaces and direct messages. The token itself must be supplied through
`existingSecret` or `externalSecrets`; it must not be placed in Helm values.
Bot identity is always selected explicitly; there is no deployment default bot.

Group-space reply footers distinguish the routed agent from the receiving bot:
`Agent: Example Agent • Mention @Example Bot to continue`.

Direct-message footers show only `Agent: Example Agent`; 1:1 replies omit the
mention prompt, including placeholders, streamed replies, and errors.

- The agent label uses the selected agent's display name from the caller-authorized
  agent API, after thread ownership is resolved. If the name cannot be read, it
  displays `Assistant`; chat dispatch continues.
- The mention prompt uses the receiving bot's catalog name. A trailing email
  label, such as `Example Bot (example-bot@example.com)`, is omitted. When no bot
  catalog entry is available, the mention prompt uses `APP_NAME`.
- Internal agent IDs remain in routing metadata.

```yaml
tags:
  webex-bot: true

webex-bot:
  bots:
    - id: primary
      name: Primary Webex bot
      tokenEnv: WEBEX_PRIMARY_BOT_TOKEN
      spaces:
        accessMode: allowlist
      directMessages:
        accessMode: allowlist
    - id: secondary
      name: Secondary Webex bot
      tokenEnv: WEBEX_SECONDARY_BOT_TOKEN
      spaces:
        accessMode: all_spaces
        defaultTeamSlug: platform
        defaultAgentId: agent-platform
      directMessages:
        accessMode: all_users
        defaultAgentId: agent-personal
  config:
    CAIPE_API_URL: http://ai-platform-engineering-caipe-ui:3000
    WEBEX_AGENT_ROUTES_MODE: db_prefer
  existingSecret: webex-bot-tokens
```

The referenced Secret must expose both token keys to the Webex bot pod:

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: webex-bot-tokens
type: Opaque
stringData:
  WEBEX_PRIMARY_BOT_TOKEN: <primary-bot-token>
  WEBEX_SECONDARY_BOT_TOKEN: <secondary-bot-token>
```

Use a distinct bot token for each live CAIPE deployment. Reusing one token starts
multiple listeners for the same bot identity and can produce duplicate replies.

## Admin Onboarding

Go to **Admin > Integrations > Webex**. Both **Configure spaces** and **1:1
Messages** have a **Webex bot** selector at the top. The selected bot scopes
discovery and configuration for the entire tab.

For a group space in `allowlist` mode, select a bot, refresh its spaces, and
choose the team and agent. Initial onboarding creates a mention route. Use the
space's **Configured spaces** details to change the route to `mention`,
`message`, or `all`. A space containing multiple configured bots can
intentionally be onboarded once for each bot; each bot retains its own mapping
and route.

| Space mode | Behavior |
|---|---|
| `disabled` | The runtime ignores group-space messages for this bot. |
| `allowlist` | Only bot/space pairs explicitly configured by an admin are handled. |
| `all_spaces` | An unmapped bot-visible space is assigned to `spaces.defaultTeamSlug` and `spaces.defaultAgentId` when its first eligible message arrives. |

There is one mutable agent route per `(bot_id, workspace_id, space_id)`. An
existing explicit route wins over the `all_spaces` default. Changing the agent
in **Configured spaces** replaces that route; it does not create another route
for the same bot and space. Auto-assignment does not overwrite an existing
mapping or explicit route.

An onboarded space stays in **Configured spaces** if its agent route is removed
or missing. Select the correct bot, open the space, and use **Add Agent** to
restore its route and access grant. The existing team mapping and authorization
checks still apply. This recovery path avoids submitting another onboarding
request for an already assigned space. Switching bots clears the previous bot's
configured and discovered rows while the selected bot's configuration loads.

For a direct message in `allowlist` mode, select a bot, then assign a deployment
user and agent. The same user can be onboarded independently for multiple bots.
Messages to a bot without a matching active allowlist entry are ignored.

### Direct-Message Modes

| Mode | Behavior |
|---|---|
| `disabled` | The runtime does not handle direct messages. |
| `allowlist` | Only bot/user pairs explicitly configured by an admin are handled; the admin-selected agent is authoritative. |
| `all_users` | Any enabled deployment user may use the bot. Without an explicit per-user route, the bot uses `directMessages.defaultAgentId`. |

Set `directMessages.accessMode` independently on every bot. `allowlist` is the
recommended mode when admins must control access and agent assignment
explicitly. In `all_users` mode, the UI lists every enabled deployment user as
allowed with the bot default selected. An admin can save a per-user agent
override, explicitly deny that user for the selected bot, or reset the row to
the inherited bot policy. Direct-message routes do not have a team.

For an inherited `all_users` route, `use <agent>` creates an in-memory override
for that Webex user and direct-message room. It is cleared when the bot pod
restarts. An explicit admin route remains authoritative. Before dispatch, the
runtime exchanges the matched deployment user's identity for an OBO bearer and
checks that user can access the selected agent through OpenFGA. A missing,
disabled, or mismatched user mapping fails closed.

## Routing and Authorization

Bot-specific ownership is stored in MongoDB:

- Space mapping: `bot_id`, `workspace_id`, and `space_id`
- Agent route key: `bot_id`, `workspace_id`, and `space_id`; `agent_id` and
  listen metadata are mutable route values
- Direct-message route: `bot_id` and Keycloak user ID

The space mapping selects the CAIPE team for that bot/space pair. Saving a new
space agent updates the single Mongo route and replaces the previous
bot-installation-to-agent tuple. A direct-message route stores only the selected
agent and user identity; it does not use the group-space team mapping.

Agent route grants use a bot-scoped OpenFGA subject:
`webex_bot_installation:<bot_id>--<workspace>--<space>`. Each installation is
linked to its `webex_bot:<bot_id>` and physical
`webex_space:<workspace>--<space>` objects. Team visibility remains attached to
the physical space, while runtime agent authorization cannot cross bot IDs.

For group messages, the runtime resolves the Webex person to a Keycloak user
and mints that user's OBO token. Before dispatch, the UI/BFF verifies the bot,
the installation's space-to-agent grant, and the user's permission to use the
agent. Reading space grants through the integration API requires a separate
CAIPE space read permission.

Set `WEBEX_MESSAGING_INTERNAL_TOKEN` to the same randomly generated token in
the bot and BFF runtime secrets. Use at least 32 random bytes encoded as hex
or unpadded base64url. Use a distinct token for each provider. The Webex bot
sends its token only to the BFF for invocation authorization. Deploy the BFF
and bot versions that support this flow together.

For direct messages, the configured Webex user must
resolve to the same enabled Keycloak user, and the runtime checks that user's
OBO token directly against the selected agent. Authorization or identity
dependency failures fail closed.

## Conversation Context

Each Webex root message and its replies map to one CAIPE conversation. The
conversation ID is deterministic from the Webex space and root message, so
replies in the same Webex thread resume the same conversation. A new top-level
message starts a separate conversation.

When `WEBEX_THREAD_CONTEXT_ENABLED` is `true`, the bot also includes a bounded
view of earlier messages from that Webex thread. Use
`WEBEX_THREAD_CONTEXT_MAX_MESSAGES` and `WEBEX_THREAD_CONTEXT_MAX_CHARS` to cap
that additional context.

The parent message and replies are fetched independently. If the parent is
unavailable (for example, Webex returns 404), accessible replies still provide
context. If the replies cannot be fetched, the parent is retained when available.
If neither fetch succeeds, the bot sends only the current request.

## Feedback on Replies

Correction instructions are hidden by default. To show them in direct messages
and spaces, set `WEBEX_FEEDBACK_HINT_ENABLED=true` on the bot and restart it.
For Helm, set `webex-bot.config.WEBEX_FEEDBACK_HINT_ENABLED` to `"true"`.
The hint requires a configured bot ID and signing secret. Hiding it leaves
written feedback, agent attribution and the group mention reminder unchanged.

Reply in the thread after the bot finishes answering. In a group space, mention
the receiving bot and write a correction such as `correction: Verify the region
before answering.` or `👎 Verify the region before answering.` In a direct
message, reply with the same text. The bot acknowledges whether it recorded your
feedback or queued a suggestion for the agent owner.

The sender needs a linked Webex account. Configure the same
`WEBEX_LINK_HMAC_SECRET` of at least 32 bytes on the Webex bot and CAIPE UI
servers so they can authenticate feedback in the originating thread.

### Rate an Answer With a Card

To enable [Webex cards](https://developer.webex.com/messaging/docs/buttons-and-cards),
set `WEBEX_FEEDBACK_CARDS_ENABLED=true` on the Webex bot and restart it.
The default is off. Use the matching feedback API and signing configuration above.

The bot posts one card in the thread after saving and delivering an answer.
Choose an optional reason, then select **👍 Helpful** or **👎 Not helpful**.
Submit again to change your rating within 30 days. Only direct messages receive
an acknowledgment. A card vote never requests a change to agent instructions.
On clients without card support, use a written correction. Clicking a native
emoji reaction does not submit a card rating.

MongoDB stores one rating per linked user and answer, including the optional
category. With `LANGFUSE_HOST`, `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY`
configured on the UI server, the API sends session scores named `all webex`
and `all` with the saved answer ID. The rating survives an export failure.
The API reports storage and export separately in `feedbackSaved` and `langfuseEnabled`.

### Enable Suggestions for a Space

1. Open **Admin > Integrations > Webex > Configure spaces** and select the bot.
2. Open the configured space and edit its agent route.
3. Select **Draft suggestions from written Webex corrections** and save.

Space suggestions are off by default and require an enabled route with an
active grant for the selected bot installation and agent. With the setting off,
the bot still records feedback in that space. Direct-message corrections can
create owner suggestions for eligible agents.

Corrections follow the agent that answered the thread. If the space switches
agents, an old reply cannot create a suggestion for the new agent. A space
read grant includes group feedback counts in Statistics. It does not grant
access to direct messages, raw corrections, or the owner's suggestions.

The agent owner can review and edit the private suggestion. **Apply to Webex
space** appends approved guidance for the selected bot, space, and agent.
Direct-message suggestions support a global proposal when enabled. Global
proposals go through a separate approval.

Space managers can view **Approved space instructions** in the route editor and
select **Remove space instructions** to clear them. Turning off suggestions
keeps approved instructions in use. Removing the route or changing its agent
removes those instructions from the route.

See [Report feedback](../features/report-feedback.md) for the owner review flow.

## Streamed Reply Limits

- Replies are bounded to **7,439 UTF-8 bytes**, including the agent footer.
- Oversized replies retain the original response prefix and reserve at least
  **100 bytes** for a full-response link. Longer links reserve their actual byte
  length. Truncated code blocks/spans are closed before the link.
- This is deterministic truncation; it makes no additional model call.
- Updates require 240 new characters and at least one second since the previous
  update. The bot reserves one edit for completion or errors, and skips unchanged
  content. Reaching the size or edit budget stops preview updates while the agent
  continues running.
- `WEBEX_MESSAGE_MAX_EDITS` defaults to **10**, matching Webex's published edit
  limit. Set it to **20** only where that higher API limit is confirmed. Values
  outside 1–20 are rejected at startup.
- A failed edit disables further preview edits. If the final edit is rejected,
  the bot posts one final reply under the same Webex thread root.
- New successful turns store the full user message and assistant response through
  the existing OBO-authenticated messages API, before publishing a link. Existing
  metadata-only turns are not backfilled.
- Set `CAIPE_UI_BASE_URL` to the public browser URL, for example
  `https://chat.example.com`. `WEBEX_LINKING_BASE_URL` is a fallback. Links use
  `/chat/<conversation-id>` and the deployment's `APP_NAME` as their label.
  Internal API URLs and OBO tokens are never included.
- Browser access retains existing SSO and conversation permissions. Receiving a
  link in a Webex space does not grant conversation access or create a public share.
- If saving the full turn fails, or the public URL is missing/invalid, the bounded
  reply reports that its full-response link is unavailable.

References: [Webex edit limits](https://help.webex.com/article/3bic4j),
[message field sizes](https://wxc-sdk.readthedocs.io/en/1.33.0/apidoc/wxc_sdk.messages.html).

## Important Environment Variables

| Variable | Purpose |
|---|---|
| `WEBEX_INTEGRATION_BOTS_JSON` | Runtime bot catalog generated by Helm from `webex-bot.bots` |
| `CAIPE_API_URL` | UI/BFF base URL |
| `CAIPE_UI_BASE_URL` | Public browser URL for full-response links |
| `WEBEX_LINKING_BASE_URL` | Fallback public browser URL |
| `APP_NAME` | Deployment name in reply footers and full-response links |
| `WEBEX_MESSAGE_MAX_EDITS` | Edit budget per message, 1–20; default `10` |
| `WEBEX_AGENT_ROUTES_MODE` | `db_prefer`, `config`, or `db_only` |
| `WEBEX_FEEDBACK_HINT_ENABLED` | Show written correction instructions on replies (default `false`) |
| `WEBEX_THREAD_CONTEXT_ENABLED` | Include bounded thread context |
| `WEBEX_THREAD_CONTEXT_MAX_MESSAGES` | Maximum earlier Webex thread messages included |
| `WEBEX_THREAD_CONTEXT_MAX_CHARS` | Maximum characters of Webex thread context included |
| `MONGODB_URI` | Route/link/team metadata storage |
| `MONGODB_DATABASE` | MongoDB database name |
| `OPENFGA_HTTP` | OpenFGA API used for bot-installation and agent grants |
| `KEYCLOAK_URL` / `KEYCLOAK_REALM` | User lookup, identity linking, and OBO token exchange |

Sensitive Webex and OAuth values belong in Kubernetes Secrets or ExternalSecrets.

See the [webex-bot chart reference](../installation/helm-charts/ai-platform-engineering/webex-bot.md)
for chart values.
