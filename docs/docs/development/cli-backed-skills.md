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
  - On the default `store` backend (`default_runtime_backend`), skills are served by `ReadOnlySkillsBackend`, which answers every write, edit and upload with an error (`services/skills_backend.py`).
  - On the `state` backend the files live in the conversation's state: an edit changes that conversation's copy, not the skill.
  - The agent can read a script. Nothing executes it.
- **No shell tool.**
  - Built-in tools are `fetch_url`, `curl`, `current_datetime`, `user_info`, `wait`, `request_user_input`, `self_identity` and the workflow tools (`services/builtin_tools.py`).
  - `curl` runs the `curl` binary with `subprocess.run(args)` and no shell, so `; id` in a command is passed to curl as arguments, not run.
  - Its `allowed_domains` and SSRF checks apply to the first URL only; `https_only` checks every URL. Other curl flags such as `-K` and `-o` are passed through.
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
from contextlib import suppress

from fastmcp import FastMCP

# Callers cannot choose the program or add flags.
CLI = ["/usr/bin/getent", "ahosts"]
HOSTNAME = re.compile(r"^(?=.{1,253}$)([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$")
TIMEOUT_SECONDS = 10
NOT_FOUND_EXIT_CODE = 2  # getent: key not found

mcp = FastMCP("cli-host-lookup")


@mcp.tool()
async def resolve_host(hostname: str) -> dict:
    """Resolve a hostname with `getent ahosts` and return its unique addresses."""
    if not HOSTNAME.fullmatch(hostname):
        raise ValueError("hostname must be a fully qualified DNS name")

    # Argument list, no shell: the hostname cannot inject flags or commands.
    proc = await asyncio.create_subprocess_exec(
        *CLI, hostname,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
        env={"PATH": "/usr/bin:/bin"},
    )
    try:
        out, _ = await asyncio.wait_for(proc.communicate(), TIMEOUT_SECONDS)
    except asyncio.TimeoutError as exc:
        raise RuntimeError(f"lookup timed out after {TIMEOUT_SECONDS}s") from exc
    finally:
        # A cancelled MCP call must also stop and reap its child.
        if proc.returncode is None:
            with suppress(ProcessLookupError):
                proc.kill()
            await proc.communicate()
    if proc.returncode not in (0, NOT_FOUND_EXIT_CODE):
        raise RuntimeError(f"lookup failed with exit code {proc.returncode}")
    addresses = list(dict.fromkeys(line.split()[0] for line in out.decode().splitlines() if line))
    return {"hostname": hostname, "addresses": addresses}


if __name__ == "__main__":
    mcp.run(
        transport="http",
        host=os.getenv("MCP_HOST", "127.0.0.1"),
        port=int(os.getenv("MCP_PORT", "8000")),
    )
```

Run it on Linux with glibc and `/usr/bin/getent` installed:

```bash
cd docs/docs/development
uv run --with "fastmcp==3.4.10" python examples/cli-mcp-wrapper/test_server.py
```

`test_server.py` starts the server over HTTP, lists its tools, resolves a real name, and checks that `-h`, `example.com; id`, `a b.example.com`, `$(id).example.com` and a trailing newline are rejected. Output from the run for this page:

```text
valid name  -> {'hostname': 'example.com', 'addresses': ['104.20.23.154', '172.66.147.243', '2606:4700:10::6814:179a', '2606:4700:10::ac42:93f3']}
rejected '-h' -> Error calling tool 'resolve_host': hostname must be a fully qualified DNS name
rejected 'example.com; id' -> Error calling tool 'resolve_host': hostname must be a fully qualified DNS name
rejected 'a b.example.com' -> Error calling tool 'resolve_host': hostname must be a fully qualified DNS name
rejected '$(id).example.com' -> Error calling tool 'resolve_host': hostname must be a fully qualified DNS name
rejected 'example.com\n' -> Error calling tool 'resolve_host': hostname must be a fully qualified DNS name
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
   - The example has no authentication. Restrict access to the agent service and put it behind an authenticated gateway before sharing it. DNS queries can expose input to external resolvers. Restrict allowed domains and DNS egress for sensitive deployments.
   - On an isolated network, set `MCP_HOST=0.0.0.0`. The default `127.0.0.1` is not reachable from another container.
   - Install `fastmcp==3.4.10` in the image.
   - Put it on the same network as dynamic-agents (compose network, or a Kubernetes service).
2. **Register it**: Agents → MCP Servers → Add Server → Custom / Blank form.
   - Display Name, Transport Type `Streamable HTTP`, Endpoint URL `https://mcp.example.test/mcp`. The runtime can forward caller or service credentials. Use plain HTTP only for isolated local tests without credentials.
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

To check the server on its own, probe it from the MCP Servers page, or call one tool with `POST /api/mcp-servers/test-tool` (HTTP servers only). A chat tests the model as well: the model can drop `; id` before calling the tool.

:::caution[Access]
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

- **Workflow.** A step is `{type, display_text, agent_id, prompt, on_error, retry?, config_override?}`, and a parallel group holds several steps (`ui/src/types/workflow-config.ts`). It invokes a dynamic agent, not a command. A one-step workflow that asked the example agent to resolve a name returned the addresses. The workflow service source is not in this repo, so this reflects its stored config type only.
- **`stdio`.** `build_mcp_connections` in `services/mcp_client.py` turns `command`, `args` and `env` into a stdio connection. Treat it as dev only: the binary must exist in the dynamic-agents image and runs with that service's privileges. In testing, a registered `python3` server ran as the dynamic-agents user, so anyone who can register an MCP server can run commands there.

## Security expectations

### Secrets

- Keep credentials out of prompts, `SKILL.md` and `ancillary_files`. Skill text is sent to the model.
- Put the CLI's credential in the MCP server's own environment. The [MCP guide](./creating-mcp-server.md) reads keys from environment variables and mounts them with `secretKeyRef` in Kubernetes.
- For per-user or stored credentials, use `credential_sources` on the MCP server record. Kinds are `secret_ref`, `provider_connection` and `caller_token`; each is injected as an `env` var or a `header` (`models.py`).
  - Resolution runs only when `USE_IMPERSONATION_TOKENS=true` (`services/mcp_client.py`).
  - Use `target: header` only for an HTTP server reached over `https://` or an authenticated encrypted tunnel. Plain `http://` sends these headers unencrypted. A `secret_ref` and a `caller_token` header both reached the example server in testing.
  - `target: env` is for `stdio` servers. On an HTTP server it stopped the whole server from loading (`unexpected keyword argument 'env'`).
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
- In a test deployment, the gateway logged each tool-call decision (`openfga_rebac`, `can_call`), and the Admin audit view showed no event for the chat or the tool call.
- If you need a record of each command, log it in the MCP server: caller, tool, redacted arguments and exit code. Never log credentials or raw tool output.

### Allowed commands

- The allowlist is your wrapper code: one fixed executable, validated arguments, no shell.
- `allowed_tools` limits which MCP tools an agent sees. It does not limit what a tool does inside.
- The built-in `curl` domain allowlist does not apply to your MCP server.

## Current limitations

- No sandboxed shell for dynamic agents: [#3642](https://github.com/caipe-io/ai-platform-engineering/issues/3642). Sandbox CLI teammates for Agent Teams are tracked separately in [#3614](https://github.com/caipe-io/ai-platform-engineering/issues/3614).
- Skills cannot bundle an executable that the platform runs.
- No per-invocation audit record for CLI commands: [#3643](https://github.com/caipe-io/ai-platform-engineering/issues/3643).
- Claude ACP agents run CLI tools under an operator tool list and are not sandboxed yet.
- The binary must be in your MCP server image; there is no packaging or distribution format for CLI-backed skills: [#3644](https://github.com/caipe-io/ai-platform-engineering/issues/3644).
