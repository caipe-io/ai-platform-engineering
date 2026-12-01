# Copyright 2026 CNOE
# SPDX-License-Identifier: Apache-2.0

import logging
import sys
from typing import Literal

import click
from fastmcp import FastMCP
from mcp_agent_auth.middleware import MCPAuthMiddleware
from starlette.middleware import Middleware

from .mcp_server import register_tools
from .autonomous import register_autonomous_tools

InputTransport = Literal["stdio", "sse", "http", "streamable-http"]
RuntimeTransport = Literal["stdio", "sse", "streamable-http"]


@click.command()
@click.option("--port", default=8000, help="Port to listen on for HTTP/SSE", envvar="MCP_PORT")
@click.option(
  "--transport",
  type=click.Choice(["stdio", "sse", "http", "streamable-http"]),
  default="streamable-http",
  envvar="MCP_MODE",
  help="Transport (stdio, sse, http/streamable-http).",
)
@click.option("--host", default="0.0.0.0", help="Host interface to bind", envvar="MCP_HOST")
@click.option("-v", "--verbose", count=True)
def main(verbose: int, transport: InputTransport, port: int, host: str) -> None:
  """Expose Autonomous task management and stable scheduling tool aliases.

  All tools use AUTONOMOUS_API_URL with the authenticated caller's token.
  """
  level = logging.INFO
  if verbose == 1:
    level = logging.INFO
  elif verbose >= 2:
    level = logging.DEBUG
  logging.basicConfig(level=level, stream=sys.stderr)

  if transport == "http":
    selected: RuntimeTransport = "streamable-http"
  else:
    selected = transport  # type: ignore[assignment]

  log_level: Literal["INFO", "DEBUG"] = "DEBUG" if level == logging.DEBUG else "INFO"
  server = FastMCP("autonomous")
  register_tools(server)
  register_autonomous_tools(server)
  if selected == "stdio":
    server.run(transport=selected)
  else:
    server.run(
      transport=selected,
      host=host,
      port=port,
      log_level=log_level,
      middleware=[Middleware(MCPAuthMiddleware)],
    )
