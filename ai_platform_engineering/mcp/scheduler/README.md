# mcp-scheduler

Generic MCP for cron-style scheduled chat fires. Wraps `caipe-scheduler`'s
REST API. Any dynamic agent that's allowed this MCP can register, list,
patch, and delete schedules.

## Tools

- `create_schedule(agent_id, title, message_template, cron, tz, attributes?, edit_agent_id?)`
- `list_schedules(agent_id?)`
- `get_schedule(schedule_id)`
- `update_schedule(schedule_id, [enabled|cron|tz|message_template|title|attributes|edit_agent_id])`
- `pause_schedule(schedule_id)` - set `enabled=false` and suspend the underlying Kubernetes CronJob
- `resume_schedule(schedule_id)` - set `enabled=true` and unsuspend the underlying Kubernetes CronJob
- `restart_schedule(schedule_id)` - alias for resume; resumes future fires, does not immediately create a Job
- `schedule_one_off(schedule_id, run_at? | delay_minutes?, message_template?, reason?, metadata?, retry_num?, retry_limit?)` - one-offs run even when the parent recurring schedule is paused, as long as the parent schedule/CronJob template still exists
- `list_one_off_runs(schedule_id, status?)`
- `delete_schedule(schedule_id)`

## Env

| Var                       | Required | Notes                                  |
|---------------------------|----------|----------------------------------------|
| `SCHEDULER_URL`           | yes      | e.g. `http://caipe-scheduler:8080`     |
| `SCHEDULER_SERVICE_TOKEN` | yes      | Shared with caipe-scheduler            |
| `MCP_MODE`                | no       | `streamable-http` (default) or `stdio` |
| `MCP_PORT`                | no       | Default 8000                           |
| `MCP_AUTH_MODE`           | no       | `none` behind AgentGateway             |

## Trust

Dynamic Agents forwards the caller JWT through AgentGateway on
`X-CAIPE-Caller-Token`. The MCP treats it as opaque and relays it as a bearer to
caipe-scheduler. The scheduler service validates the JWT, derives `owner_sub`,
and scopes every list, read, update, one-off, and delete operation to that owner.
Ownership is never accepted as an MCP tool argument.
## Autonomous task management

Set `AUTONOMOUS_API_URL` to the CAIPE UI's `/api/autonomous` endpoint to use
Autonomous Agents. The umbrella chart sets this automatically when Autonomous
is enabled. This mode requires the caller JWT in `X-CAIPE-Caller-Token` and
forwards it to the authenticated UI boundary. It does not use the scheduler
service or a shared scheduler token.

Native tools: `create_task`, `list_tasks`, `list_agents`, `get_task`,
`update_task`, `delete_task`, `run_task`, `list_task_runs`, and
`restore_task_version`. Existing scheduler tools remain compatibility aliases.
Cron, interval and signed webhook task definitions use the Autonomous API
schema. Set cron `semantics` to `unix` for standard Unix weekday/day matching.

Keep tool grants in the agent's normal `allowed_tools` configuration. The UI
checks user eligibility and agent use, and the task service enforces ownership.
