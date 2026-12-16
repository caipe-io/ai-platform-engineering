"""End-to-end check: start the server over HTTP and call the tool as an MCP client."""

import asyncio
import socket
import subprocess
import sys
from pathlib import Path

from fastmcp import Client
from fastmcp.exceptions import ToolError


async def main() -> None:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    url = f"http://127.0.0.1:{port}/mcp"
    server = subprocess.Popen(
        [sys.executable, str(Path(__file__).with_name("server.py"))],
        env={"MCP_PORT": str(port), "PATH": "/usr/bin:/bin"},
    )
    try:
        for _ in range(50):
            if server.poll() is not None:
                raise RuntimeError("MCP server exited during startup")
            try:
                socket.create_connection(("127.0.0.1", port), timeout=1).close()
                break
            except OSError:
                await asyncio.sleep(0.2)
        else:
            raise TimeoutError("MCP server did not start")
        async with Client(url) as client:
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


if __name__ == "__main__":
    asyncio.run(main())
