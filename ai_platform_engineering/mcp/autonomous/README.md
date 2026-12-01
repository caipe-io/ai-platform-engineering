# Autonomous MCP

Autonomous MCP lets an agent create and manage tasks for the signed-in user.
It is optional: Autonomous's UI and task execution work without it. Enabling
Autonomous does not deploy this MCP or grant its tools to every agent.

## Connect an agent

After an administrator enables the MCP:

1. Open **Agents**, then create an agent or edit an existing one.
2. In **Tools → MCP Tool Access**, select **Autonomous** and the tools the
   agent should use. Save the agent.
3. Start a chat and ask naturally, for example: “Every Friday at 3pm London
   time, remind me to plan next week.”

Expected result: the task appears under the selected execution agent in
**Autonomous**. You can edit it, pause/resume it, run it, and open its task chat.
Adding the MCP does not grant access to other agents or other users' tasks.
The caller still needs Autonomous eligibility and access to the target agent.

## Enable the optional MCP

Use a release containing this MCP, or build it from this checkout. The
following assumes an existing authenticated CAIPE installation with MongoDB,
Dynamic Agents and AgentGateway configured.

### Helm

The service and MCP are separate opt-ins. The example
`charts/ai-platform-engineering/values-autonomous-agents.yaml.example` enables
both. For an existing installation, the relevant values are:

```yaml
tags:
  autonomous-agents: true
  mcp-autonomous: true
caipe-ui:
  config:
    ENABLE_AUTONOMOUS_AGENTS: "true"
mcp-autonomous:
  mcp:
    agentgateway:
      enabled: true
```

Keep the installation's existing Autonomous database and owner-token-exchange
settings. The MCP calls the authenticated UI API; its default API URL follows
the Helm release name. It needs no separate Scheduler service token or
service-account credential.

To use Autonomous only through its UI, leave `tags.mcp-autonomous` false.
The MCP gateway route is `/mcp/autonomous`.

### Docker Compose

Keep the installation's existing base profiles. Add `autonomous-agents` for
task execution and `mcp-autonomous` for agent-driven task management, and set
`ENABLE_AUTONOMOUS_AGENTS=true` for the UI. For a source checkout, use
`docker-compose.dev.yaml` with `--build`; prebuilt installations must select
an image release containing this change.

The `autonomous-agents` profile alone does not start the MCP. The
`mcp-autonomous` profile alone does not start the task-execution service.

### Register the server and allow users

First-run discovery can populate an empty MCP catalog. On an existing
installation, an organization administrator registers the new gateway route
with the authenticated API:

```http
POST /api/mcp-servers/agentgateway/sync
Content-Type: application/json

{"ids":["autonomous"]}
```

Then confirm **Autonomous** appears under **Agents → MCP Servers**. Its
built-in credential mapping forwards the caller's token through AgentGateway;
users do not paste a token into the agent configuration. This registration
does not attach the MCP to any agent. Select its tools in the agent editor.

An organization administrator enables Autonomous for the user's team under
**Admin → Security & Policy → Autonomous Enablement**. Existing agent and
task-ownership permissions still apply.

## Tools

`create_task`, `list_tasks`, `list_agents`, `get_task`, `update_task`,
`delete_task`, `run_task`, `list_task_runs`.

`update_task` accepts `task_id` and `changes`. Unspecified top-level fields
are preserved; supply a complete `trigger` when changing its schedule.
Set `enabled=false` to pause or `enabled=true` to resume. A task must be
enabled before `run_task` can execute it.

Cron follows the existing Autonomous/APScheduler dialect: Monday is `0`,
Sunday is `6`, and restricted day-of-month and weekday fields both apply.
Use named weekdays such as `MON-FRI` or `FRI` to avoid Unix cron numbering.
Write the task prompt as the work to perform at each run, with enough context
for the agent to act without the setup conversation.
Scheduled results appear in the task's own chat, linked by the returned
`chat_url`, separately from the chat used to create it. This is a relative UI
link, so agents can use it without guessing a deployment hostname.

## Connection

Run `mcp-server-autonomous --transport streamable-http --port 8000`.
Set `AUTONOMOUS_API_URL` to the authenticated UI endpoint, such as
`http://caipe-ui:3000/api/autonomous`. The gateway exposes `/mcp/autonomous`.
The standard caller-token credential source supplies the API bearer token. It cannot
select a different owner. No Scheduler service token is used.
