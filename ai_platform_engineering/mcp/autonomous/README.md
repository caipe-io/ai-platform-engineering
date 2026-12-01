# Autonomous MCP

Manage Autonomous tasks as the authenticated caller. Scheduler remains a
separate service with its existing tools.

1. Enable `tags.autonomous-agents`, `tags.mcp-autonomous` and
   `mcp-autonomous.mcp.agentgateway.enabled` in Helm, or use the
   `autonomous` Docker Compose profile.
2. Give the relevant agent access to the Autonomous MCP server.
3. Ask the agent to create or change a task. Use `list_agents` to discover
   permitted target IDs before creating it.

Expected result: the task appears under its target agent in Autonomous.
Users can edit it, pause/resume it, or run it from the task controls.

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
