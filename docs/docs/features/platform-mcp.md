---
title: Platform MCP
description: Propose CAIPE configuration changes from chat, Codex, Claude Code, or OpenCode and review them in CAIPE.
---

# Platform MCP

Use the **CAIPE helper** in the lower right to ask how something works or prepare a
configuration change. Expand the helper for its full chat timeline and open
**History** to revisit chats saved under your account. When you ask
which agents are available, the helper uses the Agents catalog’s visibility
rules and distinguishes ownership, team sharing, and deployment configuration.
The helper receives the current page name on recognized routes and a selected
resource when available. Resource access still uses the usual permission checks.

Ask where to find a setting or navigation item. For supported controls, select
**Show me** to navigate there and highlight the control when it is visible to
you. The highlight clears on navigation or when you press Escape.

Refreshing the tab restores the helper's open state and last saved chat for
the signed-in account. Conversation content comes from your private history.

Choose **Attach images**, paste, or drag an image into the composer to show the
helper a screenshot. It accepts up to three PNG, JPEG, GIF, or WebP images per
message, at most 2 MiB each and 4 MiB total. Image bytes expire after seven days.
Saved history shows the attachment name and size.
On a regular chat page, it can explain supported warnings from the latest reply.

To give a Dynamic Agent access to Platform MCP, open **Agent Builder → Tools →
Built-in Tools** and turn on **Platform management**. It is off by default for
Dynamic Agents. The platform helper has this capability built in.
You can also ask the helper to toggle a built-in tool for an agent you can edit.
It checks the current tool catalog and prepares a diff for your approval.

Ask an enabled agent to explain its instructions or use a different behavior in
future chats. If you can edit the agent, it can prepare a prompt change and show
the changed lines in the conversation. In web chat, select **Apply change** or
**Discard proposal**. When a bot shows a confirmation command, reply with that
command in the same thread.

In a shared Slack channel or Webex space, the current agent owner can ask the
bot to append a prompt instruction, change the model, enable or disable the
agent or a built-in tool, add a public web source, or create an empty
collection. Shared prompt reviews show only the appended instruction.
Use a linked direct message or the Helper for other edits, including prompt
replacements, subagent changes and collection membership. Private knowledge
reviews identify the target collection or agent, show the selections and
explain whether the change clears the agent's search restriction. Knowledge
Base permissions still apply.
Slack and Webex show reviewable changes inline in the original thread. In Slack,
only the agent owner who requested the change sees **Approve** and **Reject**.
After the decision, the same message shows the outcome below the diff. In Webex,
the owner mentions the bot with the confirmation command and gets the outcome
as a reply in the thread. The platform checks ownership again before applying
the change. In a shared thread, other participants can keep asking questions
while the owner reviews the proposal. In direct messages, approval or rejection
resumes the paused turn.

[Written corrections](./report-feedback.md#correct-an-answer) from CAIPE,
Slack and Webex reach the agent owner for private review. The owner can edit
a suggestion and propose a global prompt change for separate approval.
An opted-in Slack channel or Webex space also supports scoped guidance.

Approved public crawls connect directly to validated public addresses.
HTTPS connections verify the server certificate against the original hostname.
Redirects and retries stay within the approved site and path. The worker
checks each new connection's DNS answers.

For reviewed schedule updates, upgrade the Scheduler before the UI. The UI
sends the schedule version from the reviewed diff so the Scheduler can reject
an update if someone saved a newer version. Older Scheduler versions reject
requests that include the `expected_version` field.

## Turn the helper on or off

Admins can open **Admin → Platform configuration → Defaults → CAIPE helper**
and switch **Show the CAIPE helper** on or off for everyone. This setting
controls the floating launcher, new helper messages, and access to saved helper
history. History is available again when the helper is turned back on.
The deployment configuration controls Platform MCP and external OAuth.
The Helper requires a model selected under **Admin → Platform configuration →
Defaults → Platform LLM**.

Set **Helper chat expiry (days)** in the same card. The default is 90 days
of inactivity. Shortening the interval asks for confirmation because it can
archive inactive Helper chats for everyone in the deployment. In **History**,
use **Archive conversation** to move a chat to the
shared chat **Archive** immediately. Use the Archive to restore either type of
chat or delete it permanently. Archived chats follow the same seven-day
cleanup window.

### Product documentation

The helper searches built-in CAIPE guides and cites its sources. Product help is
available with Knowledge Bases disabled. Deployments without the bundled
guides can retrieve a fixed set of public pages under `https://caipe.io/docs/`.

## Connect an external client

The heading and sign-in prompt use the deployment's `APP_NAME`. The examples
below use the default client alias, `caipe`. For a custom name, use the alias
shown in **Settings → Connect** for all commands and configuration keys.
For an existing connection, keep the alias you originally configured.

1. Open **Settings → Connect**, or select
   **Connect an AI client** in the CAIPE Tour.
2. Follow the setup for Codex, Claude Code, or OpenCode. The client opens CAIPE sign-in in
   your browser. If you previously configured a static bearer token, remove that
   setting from the client's CAIPE entry before signing in.
3. If Codex asks you to sign in again, run `codex mcp login caipe`.

For OpenCode, copy the configuration into your project's `opencode.json` or
`opencode.jsonc`. If the file already exists, merge the `caipe` entry into
`mcp.servers`. From that project, run `opencode mcp auth caipe` to sign in and
`opencode mcp list` to check the connection. To switch accounts, run
`opencode mcp logout caipe` before signing in again. See the
[OpenCode MCP guide](https://opencode.ai/docs/mcp-servers#oauth).

The client refreshes access while its OAuth authorization is valid. Other MCP clients
can discover OAuth from the Streamable HTTP endpoint at `/api/mcp`.

## Review a change

Ask the helper or connected client to prepare a change. Review the before and
after values in the conversation. In the helper, choose **Apply change** or
**Discard proposal** on the proposal. From an external client, open the
returned review link in your signed-in browser. This works even when the
Helper is disabled. You can also paste `Review chg_…` into the Helper. CAIPE checks current permissions and the target revision
again at apply time. Pending proposals expire after 24 hours.
The helper can correct validation errors in the same turn and can save one
proposal per turn.
The Helper pauses when a proposal is ready. Apply or discard it to resume the same
turn. The Helper checks the result and continues any remaining steps. Each
subsequent change pauses for review. If the runtime no longer has the paused
turn, check the saved proposal for its outcome and send a new message.

The helper can show the current prompt of an agent you can view in the Agents
workspace, including a deployment-configured default. Deployment-configured
agents are read-only in CAIPE. You can ask the helper to prepare a team-owned
copy with a new name and an owner team you select. The proposal carries the
source instructions, description, model, and explicit knowledge scope into
review. The source agent keeps its settings and sharing.

To make an accessible agent the default for your own new chats, select it under
**Settings → Chat & agents → Default agents**. New agents created through the
helper require an eligible owner team.

| Resource | Examples |
|---|---|
| Agent | Create a private team-owned agent. Edit its instructions, description, or model. |
| Skill | Create or edit instructions and supported metadata. |
| Workflow | Create or edit a workflow and its supported steps. |
| Schedule | Create or edit an owned agent schedule, including its cron and timezone. |
| Autonomous task | Create or edit an owned task with a cron or interval trigger when Autonomous is available. |
| Web source | Review a public URL and its crawl limits, start ingestion, and check its status. |
| Knowledge base | Create or edit a private collection of accessible datasources and attach it to an agent. |

To create an agent and a schedule, approve the agent first, then use the created
agent ID in a second proposal. Continue to configure credentials, transfers of
ownership, sharing, and deletion in their existing product screens. The
toolset exposes selected management fields and excludes credential values.
Keep secret values out of prompts, instructions, and proposed changes.

### Give an agent website documentation

1. Ask the Helper to prepare a web source for the documentation URL. Review
   the path and crawl limits. Applying the proposal saves the source and starts
   ingestion using the existing Knowledge Bases permissions.
2. Ask the Helper to check the source's ingestion status. After it completes,
   ask for a private collection that includes the source and review the proposal.
3. Ask the Helper to attach the collection to an agent you can edit. Review
   the updated knowledge scope and the built-in search tool if it needs enabling.
   Each caller still needs Search access to the collection and its sources.

Use **Knowledge Bases** to manage existing connector settings, share collections,
or retry an ingestion job. The Helper can report the signed-in account and model
used for its current turn.

## Enable the endpoint

- Set `CAIPE_PLATFORM_MCP_ENABLED=true` in the UI service environment. With Helm,
  set `caipe-ui.config.CAIPE_PLATFORM_MCP_ENABLED` to the string `"true"`.
- Keep normal CAIPE sign-in and authorization enabled. Set `NEXTAUTH_URL` to the
  canonical public origin. Use HTTPS for a shared deployment. HTTP is supported
  on local loopback.
- For external clients on Helm, set
  `caipe-ui.config.CAIPE_PLATFORM_MCP_OAUTH_ENABLED: "true"`,
  `keycloak.mcpDcr.enabled: true`, and set `keycloak.mcpDcr.resourceUrl` to
  the complete public MCP URL, such as `https://caipe.example.com/api/mcp`.
  Include any deployment-specific first-party client IDs that still need the
  platform API audience in `keycloak.mcpDcr.platformClientIds`.
- With Compose, set `MCP_DCR_ENABLED=true` and `MCP_DCR_RESOURCE_URL` to the
  complete MCP URL. Include `resource-indicators` in `KEYCLOAK_FEATURES`.
  Recreate Keycloak and rerun `keycloak-init` to reconcile the existing realm.
- Route `/api/mcp` and `/.well-known/oauth-protected-resource/api/mcp` through the
  CAIPE UI ingress. Clients need access to the public Keycloak realm issuer in
  `OIDC_ISSUER`. Verify the unauthenticated MCP request returns a 401 challenge
  linking to the protected resource metadata.
- For the in-chat agent tools, the Dynamic Agents runtime reaches the UI via
  its existing `CAIPE_API_URL`. The helper uses the selected platform model
  and the display name configured in `APP_NAME`.
- Bot proposals use the existing linked-user Keycloak token exchange
  and Dynamic Agents streaming path. Linked-user exchanges request `openid`
  so CAIPE can verify the required sign-in group through UserInfo. The UI and bots must agree on any
  customized bot client IDs and audiences. Webex also needs the same
  `WEBEX_LINK_HMAC_SECRET` in the bot and UI. Detached Harness Engine runs
  use their own tool configuration.

CAIPE management chat uses the first-party MCP endpoint at
`/api/platform/helper/mcp`. RAG search MCP, the Skills Gateway, and scheduler
and autonomous runtime tools use their existing connections.
