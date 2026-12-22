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
