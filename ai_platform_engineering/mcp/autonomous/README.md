# Autonomous MCP

Manage Autonomous tasks through the authenticated CAIPE API. Agents can discover
usable target agents, create cron, interval or webhook tasks, edit or delete
them, run them, inspect results and restore configuration versions.

## Configuration

Set `AUTONOMOUS_API_URL` to the UI proxy, for example
`http://caipe-ui:3000/api/autonomous`. Start `mcp-server-autonomous` with
`MCP_MODE=streamable-http`, `MCP_HOST=0.0.0.0` and `MCP_PORT=8000`.
`HTTP_TIMEOUT` defaults to 30 seconds.

AgentGateway forwards the authenticated caller token in `X-CAIPE-Caller-Token`.
The MCP server passes it as a bearer token to the UI proxy. The proxy verifies
identity, Autonomous eligibility, task ownership and agent access. Tools cannot
choose another execution owner. No shared Scheduler token is used.

## Tools

Native tools: `create_task`, `list_tasks`, `list_agents`, `get_task`,
`update_task`, `delete_task`, `run_task`, `list_task_runs`,
`restore_task_version`.

The installed tool names `create_schedule`, `list_schedules`, `get_schedule`,
`update_schedule`, `pause_schedule`, `resume_schedule`, `restart_schedule`,
`schedule_one_off`, `list_one_off_runs` and `delete_schedule` remain aliases
into the same Autonomous lifecycle. The gateway catalog retains the `scheduler`
ID and `/mcp/scheduler` path so existing agent permissions continue to work.
All tools require `AUTONOMOUS_API_URL`. There is only one execution backend.
