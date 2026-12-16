"""End-to-end check: start the server over HTTP and call the tool as an MCP client."""

import asyncio
import socket
import subprocess
import sys
import time
from pathlib import Path

from fastmcp import Client
from fastmcp.exceptions import ToolError

with socket.socket() as _s:
    _s.bind(("127.0.0.1", 0))
    PORT = str(_s.getsockname()[1])
URL = f"http://127.0.0.1:{PORT}/mcp"


async def main() -> None:
    server = subprocess.Popen(
        [sys.executable, str(Path(__file__).with_name("server.py"))],
        env={"MCP_PORT": PORT, "PATH": "/usr/bin:/bin"},
    )
    try:
        for _ in range(50):
            try:
                socket.create_connection(("127.0.0.1", int(PORT)), timeout=1).close()
                break
            except OSError:
                time.sleep(0.2)
        async with Client(URL) as client:
            tools = [t.name for t in await client.list_tools()]
            assert tools == ["resolve_host"], tools

            ok = await client.call_tool("resolve_host", {"hostname": "example.com"})
            print("valid name  ->", ok.data)
            assert ok.data["hostname"] == "example.com" and ok.data["addresses"]

            for bad in ["-h", "example.com; id", "a b.example.com", "$(id).example.com", "example.com\n"]:
                try:
                    await client.call_tool("resolve_host", {"hostname": bad})
                except ToolError as exc:
                    print(f"rejected {bad!r} ->", exc)
                else:
                    raise AssertionError(f"accepted {bad!r}")
    finally:
        server.terminate()
        server.wait(timeout=10)


asyncio.run(main())
