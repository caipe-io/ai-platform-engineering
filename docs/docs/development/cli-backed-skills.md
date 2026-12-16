---
sidebar_label: CLI-Backed Skills
---

# CLI-Backed Skills and Plugins

How to give an agent a command-line tool.

## Short answer

- **Supported:** wrap the CLI in an [MCP server](./creating-mcp-server.md), then let a skill tell the agent when to call it.
- **Not supported:** shipping a script inside a skill and having a dynamic agent run it.
- A dynamic agent has no shell tool. A skill is instructions plus files the agent can read.

```mermaid
flowchart LR
    S["Skill<br/>(SKILL.md: when and how)"] -. guides .-> A["Dynamic agent"]
    A -->|"typed MCP tool call"| M["MCP server<br/>(your container)"]
    M -->|"fixed argv, no shell"| C["CLI binary"]
    M -->|"structured result"| A
```

## Why skill scripts do not run

Checked against the code in this repo:

- **Skill files are read-only text.**
  - `ancillary_files` are copied into `/skills/<source>/<skill>/...` by `build_skills_files` (`dynamic_agents/services/skills.py`).
  - The backend is `ReadOnlySkillsBackend`; it answers every write, edit and upload with an error (`services/skills_backend.py`).
  - The agent can read a script. Nothing executes it.
- **No shell tool.**
  - Built-in tools are `fetch_url`, `curl`, `current_datetime`, `user_info`, `wait`, `request_user_input`, `self_identity` and the workflow tools (`services/builtin_tools.py`).
  - `curl` runs the `curl` binary with `subprocess.run(args)` and no shell. Its `allowed_domains`, `https_only` and SSRF checks apply to the first URL in the command.
- **The `sandbox` backend is not implemented.**
  - `models.py` accepts `type: "sandbox"`.
  - `agent_runtime.py` only branches on `store`; any other value uses the default state backend.
  - deepagents documents its `execute` tool as "Only available on backends implementing SandboxBackendProtocol", and neither the state nor the store backend does.

## Pattern: skill + MCP server

1. **MCP server** owns the CLI. It exposes one typed tool per operation.
2. **Skill** says when to use the tool and how to read its output.
3. **Agent** lists the MCP server in `allowed_tools` and the skill in `skills`.

Rules for the wrapper:

- Fixed executable. The caller never chooses the program or its flags.
- Validate each argument before use (allowlist or regex).
- Build an argv list. Never pass a string to a shell.
- Set a timeout and a minimal environment.
- Return structured JSON, not raw terminal output.
- Fail with a clear error the agent can act on.

## Working example

Files: [`examples/cli-mcp-wrapper/`](https://github.com/caipe-io/ai-platform-engineering/tree/main/docs/docs/development/examples/cli-mcp-wrapper)

### MCP server (`server.py`)

```python
"""MCP wrapper around a command-line tool.

The agent never gets a shell. It calls one typed tool; this server maps the
validated argument onto a fixed argv list and returns structured output.
"""

import asyncio
import os
import re

from fastmcp import FastMCP

# Fixed executable: callers cannot choose the program or add flags.
CLI = ["getent", "ahosts"]
HOSTNAME = re.compile(r"^(?=.{1,253}$)([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$")
TIMEOUT_SECONDS = 10
NOT_FOUND_EXIT_CODE = 2  # getent: key not found

mcp = FastMCP("cli-host-lookup")


@mcp.tool()
async def resolve_host(hostname: str) -> dict:
    """Resolve a hostname with `getent ahosts` and return its unique addresses."""
    if not HOSTNAME.match(hostname):
        raise ValueError("hostname must be a fully qualified DNS name")

    # Argument list, no shell: the hostname cannot inject flags or commands.
    proc = await asyncio.create_subprocess_exec(
        *CLI, hostname,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        env={"PATH": os.environ.get("PATH", "/usr/bin:/bin")},
    )
    try:
        out, err = await asyncio.wait_for(proc.communicate(), TIMEOUT_SECONDS)
    except asyncio.TimeoutError:
        proc.kill()
        raise RuntimeError(f"lookup timed out after {TIMEOUT_SECONDS}s")
    if proc.returncode not in (0, NOT_FOUND_EXIT_CODE):
        raise RuntimeError(f"lookup failed: {err.decode().strip()[:200]}")
    addresses = list(dict.fromkeys(line.split()[0] for line in out.decode().splitlines() if line))
    return {"hostname": hostname, "addresses": addresses}


if __name__ == "__main__":
    mcp.run(
        transport="http",
        host=os.getenv("MCP_HOST", "127.0.0.1"),
        port=int(os.getenv("MCP_PORT", "8000")),
    )
```

Run it locally:

```bash
cd docs/docs/development
uv venv && uv pip install "fastmcp==3.4.10"
python examples/cli-mcp-wrapper/test_server.py
```

`test_server.py` starts the server over HTTP, lists its tools, resolves a real name, and checks that `-h`, `example.com; id`, `a b.example.com` and `$(id).example.com` are rejected. Output from the run for this page:

```text
valid name  -> {'hostname': 'example.com', 'addresses': ['104.20.23.154', '172.66.147.243', '2606:4700:10::6814:179a', '2606:4700:10::ac42:93f3']}
rejected '-h' -> Error calling tool 'resolve_host': hostname must be a fully qualified DNS name
rejected 'example.com; id' -> Error calling tool 'resolve_host': hostname must be a fully qualified DNS name
rejected 'a b.example.com' -> Error calling tool 'resolve_host': hostname must be a fully qualified DNS name
rejected '$(id).example.com' -> Error calling tool 'resolve_host': hostname must be a fully qualified DNS name
```

### Skill (`SKILL.md`)

```markdown
---
name: host-lookup
description: Resolve a hostname to IP addresses with the host-lookup MCP tool.
---

# Host lookup

1. Call `resolve_host` with a fully qualified hostname.
2. Report the `addresses` list. An empty list means the name did not resolve.
3. Do not try to run commands. If the tool returns an error, show it to the user.
```

### Wire it up

1. **Run the server** where the dynamic-agents service can reach it.
   - Set `MCP_HOST=0.0.0.0`. The default `127.0.0.1` is not reachable from another container.
   - Install `fastmcp==3.4.10` in the image.
   - Put it on the same network as dynamic-agents (compose network, or a Kubernetes service).
2. **Register it**: Agents → MCP Servers → Add Server → Custom / Blank form.
   - Display Name, Transport Type `Streamable HTTP`, Endpoint URL `http://<host>:<port>/mcp`.
   - The API names are `transport: http` and `endpoint`.
   - The id is generated as `mcp-<slug>` from the display name.
   - With AgentGateway configured, the stored endpoint becomes `<gateway>/mcp/<id>` and your URL is the gateway's target (`build_mcp_connections` in `services/mcp_client.py`).
3. **Create the skill**: the skill editor is a three-step wizard (Overview, Skill content, Tools). Paste the `SKILL.md` above as the content.
4. **Create the agent**: a six-step wizard (Basic Info, Instructions, Tools, Knowledge, Skills, Advanced).
   - Tools → MCP Tool Access: tick the server. The UI probes it first.
   - Skills: attach the skill.
   - Stored as `allowed_tools: {"<server id>": ["resolve_host"]}` and `skills`.
   - Basic Info → LLM Model: pick a model your deployment can reach. If the model call fails, the tool loads but the response is interrupted.
5. **Chat** with the agent and ask it to resolve a hostname. Expect one tool call, then the addresses: `example.com resolves to: ...`. The dynamic-agents log shows the call as `Tool call: tool=<server id>_resolve_host ... status=success`.

Typed inputs come from the Python signature; the result is the returned dict.

:::caution Access
The Add Server form has no visibility or team field, so a server registered in the UI is owner-private. Where private resources are enforced, the platform's authorization layer can deny it, and the agent loads no tools from it (`MCP tool access denied`, or `loaded 0 tools from 0/1 MCP servers` in the dynamic-agents log). If that happens, check the server's access grants with your administrator before debugging the wrapper.
:::

## Runtime boundaries

| Where | Can run a CLI? | Use it for |
|---|---|---|
| **Dynamic agent** | No. No shell tool; skill files are read-only. | Reasoning, calling tools |
| **MCP server** | Yes. Your container, your process. | The supported place for a CLI |
| **Workflow** | No. | Sequencing agents |
| **`stdio` MCP transport** | Yes, but the command runs inside the dynamic-agents process. | Local development only |
| **Claude ACP agent** | Yes, under an operator tool list; not sandboxed yet. | See the [threat model](../security/claude-acp-threat-model.md) |

Notes:

- **Workflow.** A step is `{agent_id, prompt, on_error, config_override}` (`ui/src/types/workflow-config.ts`). It invokes a dynamic agent, not a command. The workflow service source is not in this repo, so this reflects its stored config type only.
- **`stdio`.** `build_mcp_connections` in `services/mcp_client.py` turns `command`, `args` and `env` into a stdio connection. Treat it as dev only: the binary must exist in the dynamic-agents image and runs with that service's privileges.

## Security expectations

### Secrets

- Keep credentials out of prompts, `SKILL.md` and `ancillary_files`. Skill text is sent to the model.
- Put the CLI's credential in the MCP server's own environment. The [MCP guide](./creating-mcp-server.md) reads keys from environment variables and mounts them with `secretKeyRef` in Kubernetes.
- For per-user or stored credentials, use `credential_sources` on the MCP server record. Kinds are `secret_ref`, `provider_connection` and `caller_token`; each is injected as an `env` var or a `header` (`models.py`).
- The wrapper above passes the CLI only `PATH`.
- The ACP threat model warns that tool arguments and results "can contain secrets or personal data" and that there is "no universal content redaction or model DLP guarantee".

### RBAC

- Dynamic Agents is a policy enforcement point: it "asks the Centralized Authorization Service (CAS) for the decision" and "performs no in-process OpenFGA checks" (`auth/authz.py`).
- Agent use is checked on `agent#can_use`. Per-tool authorization "happens at MCP invocation time" (`security/rbac/architecture.md`).
- Creating an agent writes "the agent-to-tool caller tuples". Grant the CLI tool only to agents that need it.
- AgentGateway needs `caller` on `mcp_gateway:list` before it proxies MCP tool calls.

### Audit

- The platform audits authorization decisions, not CLI invocations. DA "writes no audit of its own"; decisions go to `audit-service`.
- If `audit-service` is unavailable, "producers log a warning and drop the audit batch".
- If you need a record of each command, log it in the MCP server: caller, tool, validated arguments, exit code.

### Allowed commands

- The allowlist is your wrapper code: one fixed executable, validated arguments, no shell.
- `allowed_tools` limits which MCP tools an agent sees. It does not limit what a tool does inside.
- The built-in `curl` domain allowlist does not apply to your MCP server.

## Current limitations

- No sandboxed shell for dynamic agents. Sandbox CLI teammates are tracked in [#3614](https://github.com/caipe-io/ai-platform-engineering/issues/3614).
- Skills cannot bundle an executable that the platform runs.
- No per-invocation audit record for CLI commands.
- Claude ACP agents run CLI tools under an operator tool list and are not sandboxed yet.
- The binary must be in your MCP server image; there is no packaging or distribution format for CLI-backed skills.
