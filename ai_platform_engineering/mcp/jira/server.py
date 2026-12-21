#!/usr/bin/env python3
"""
Jira MCP Server

This server provides a Model Context Protocol (MCP) interface to the Jira API,
allowing large language models and AI assistants to manage Jira resources.
"""
import os
import logging
from dotenv import load_dotenv
from fastmcp import FastMCP
from starlette.middleware import Middleware
from mcp_agent_auth.middleware import MCPAuthMiddleware
from utils.logging import setup_logging

# Import tools
from tools.jira import attachments
from tools.jira import issues
from tools.jira import users
from tools.jira import search
from tools.jira import transitions
from tools.jira import worklog
from tools.jira import links
from tools.jira import fields
from tools.jira import projects
from tools.jira import comments
from tools.jira import sprints
from tools.jira import boards
from tools.jira import backlogs
from tools.jira import filters

def main():
    # Load environment variables
    load_dotenv()

    # Configure logging. Default to WARNING to avoid noisy MCP protocol logs
    # and accidental Jira payload disclosure; opt into DEBUG locally when needed.
    log_level_name = os.getenv("MCP_JIRA_LOG_LEVEL", "WARNING").upper()
    log_level = getattr(logging, log_level_name, logging.WARNING)
    setup_logging(log_level)

    # Get MCP configuration from environment variables
    MCP_MODE = os.getenv("MCP_MODE", "STDIO")

    # Get host and port for server
    MCP_HOST = os.getenv("MCP_HOST", "localhost")
    MCP_PORT = int(os.getenv("MCP_PORT", "8000"))

    logging.info(f"Starting MCP server in {MCP_MODE} mode on {MCP_HOST}:{MCP_PORT}")

    # Get agent name from environment variables
    SERVER_NAME = os.getenv("SERVER_NAME", "JIRA")
    logging.info('*'*40)
    logging.info(f"MCP Server name: {SERVER_NAME}")
    logging.info('*'*40)

    # Create server instance
    mcp = FastMCP(f"{SERVER_NAME} MCP Server")

    # Register Jira tools
    mcp.tool()(attachments.upload_attachment)
    mcp.tool()(attachments.download_attachment)
    mcp.tool()(attachments.get_issue_attachments)
    mcp.tool()(users.get_current_user_account_id)
    mcp.tool()(users.handle_user_operations)
    mcp.tool()(issues.get_issue)
    mcp.tool()(issues.create_issue)
    mcp.tool()(issues.update_issue)
    mcp.tool()(issues.assign_issue)
    mcp.tool()(issues.create_issue_link)
    mcp.tool()(issues.remove_issue_link)
    mcp.tool()(search.search)
    mcp.tool()(search.check_jql_match)
    mcp.tool()(search.get_approximate_count)
    mcp.tool()(transitions.get_transitions)
    mcp.tool()(transitions.transition_issue)
    mcp.tool()(worklog.get_worklog)
    mcp.tool()(worklog.add_worklog)
    mcp.tool()(links.get_link_types)
    mcp.tool()(links.link_to_epic)
    mcp.tool()(links.get_epic_issues)

    # Register field discovery tools
    mcp.tool()(fields.get_field_info)
    mcp.tool()(fields.list_custom_fields)
    mcp.tool()(fields.get_epic_link_field)
    mcp.tool()(fields.refresh_field_cache)

    # Register project tools
    mcp.tool()(projects.get_project)
    mcp.tool()(projects.search_projects)
    mcp.tool()(projects.list_projects)

    # Register comment tools
    mcp.tool()(comments.get_comments)
    mcp.tool()(comments.get_comment)
    mcp.tool()(comments.add_comment)
    mcp.tool()(comments.add_internal_comment)
    mcp.tool()(comments.update_comment)
    mcp.tool()(comments.delete_comment)

    # Register sprint tools
    mcp.tool()(sprints.create_sprint)
    mcp.tool()(sprints.get_sprint)
    mcp.tool()(sprints.update_sprint)
    mcp.tool()(sprints.delete_sprint)
    mcp.tool()(sprints.get_sprint_issues)
    mcp.tool()(sprints.move_issues_to_sprint)
    mcp.tool()(sprints.swap_sprint)
    mcp.tool()(sprints.get_issue_sprint)

    # Register board tools
    mcp.tool()(boards.get_all_boards)
    mcp.tool()(boards.create_board)
    mcp.tool()(boards.get_board)
    mcp.tool()(boards.delete_board)
    mcp.tool()(boards.get_board_configuration)
    mcp.tool()(boards.get_board_issues)
    mcp.tool()(boards.get_board_sprints)
    mcp.tool()(boards.get_board_epics)
    mcp.tool()(boards.get_board_versions)
    mcp.tool()(boards.get_board_projects)

    # Register backlog tools
    mcp.tool()(backlogs.get_backlog_issues)
    mcp.tool()(backlogs.move_issues_to_backlog)
    mcp.tool()(backlogs.move_issues_to_backlog_for_board)
    mcp.tool()(backlogs.get_issues_without_epic)
    mcp.tool()(backlogs.get_board_issues_for_epic)

    # Register filter tools
    mcp.tool()(filters.create_filter)
    mcp.tool()(filters.get_filter)
    mcp.tool()(filters.search_filters)
    mcp.tool()(filters.update_filter)
    mcp.tool()(filters.delete_filter)

    # Run the MCP server
    mode = MCP_MODE.lower()
    if mode == "http":
        cert = os.getenv("MCP_TLS_CERT_FILE")
        key = os.getenv("MCP_TLS_KEY_FILE")
        if bool(cert) != bool(key):
            raise ValueError("Configure both MCP_TLS_CERT_FILE and MCP_TLS_KEY_FILE")
        tls = {"ssl_certfile": cert, "ssl_keyfile": key} if cert else {}
        mcp.run(
            transport=mode, host=MCP_HOST, port=MCP_PORT,
            middleware=[Middleware(MCPAuthMiddleware)], uvicorn_config=tls,
        )
    elif mode == "sse":
        mcp.run(transport=mode, host=MCP_HOST, port=MCP_PORT)
    else:
        mcp.run(transport=mode)
    logging.info("="*40)
    logging.info(f"{SERVER_NAME} MCP server started successfully.")
    logging.info("="*40)

# Start server when run directly
if __name__ == "__main__":
    main()