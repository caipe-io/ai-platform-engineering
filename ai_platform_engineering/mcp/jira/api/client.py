"""Jira API client

This module provides a client for interacting with the Jira API.
It handles authentication, request formatting, and response parsing.
"""

import os
import base64
import hashlib
import json
import logging
import asyncio
import re
import time
from typing import Optional, Dict, Tuple, Any
from urllib.parse import urlparse
import httpx
from dotenv import load_dotenv
from fastmcp.server import dependencies
from mcp_agent_auth.token import get_request_token
from starlette.datastructures import Headers

from config import MCP_JIRA_MOCK_RESPONSE

# Load environment variables
load_dotenv()

# Constants
# Update the base URL to be specific to Jira API

# Atlassian 3LO OAuth access tokens (delivered via the CAIPE credential exchange
# on X-CAIPE-Provider-Token) are NOT accepted against a site URL such as
# https://<site>.atlassian.net/rest/...; they only work against the Atlassian
# API gateway https://api.atlassian.com/ex/jira/<cloudId>/rest/... . Static API
# tokens (Basic auth) continue to target the site URL. When we authenticate with
# a provider OAuth token we therefore resolve the cloud id from the accessible-
# resources endpoint and rewrite the base URL to the gateway form.
ATLASSIAN_OAUTH_GATEWAY = "https://api.atlassian.com"
ATLASSIAN_ACCESSIBLE_RESOURCES_URL = "https://api.atlassian.com/oauth/token/accessible-resources"
# Cache resolved cloud ids per access token so we do not call accessible-resources
# on every tool invocation. Keyed by a sha256 of the token; short TTL bounds drift.
_CLOUD_ID_CACHE: Dict[str, Tuple[str, float]] = {}
_CLOUD_ID_CACHE_TTL_S = 600.0
# An alias can never look like a URL, so a URL-valued selector never matches.
_SITE_ALIAS = re.compile(r"[A-Za-z0-9_-]+")
_HTTPS_ORIGIN = re.compile(r"(https://(?:[A-Za-z0-9-]+\.)*[A-Za-z0-9-]+(?::[0-9]+)?)/?")


# Configure logging
logging.basicConfig(
    level=logging.DEBUG,
    format="%(asctime)s - %(levelname)s - %(name)s - %(message)s",
)
logger = logging.getLogger("jira_mcp")


def _request_headers() -> Headers:
    """Read credentials from this request only. STDIO has no HTTP context."""
    try:
        return dependencies.get_http_request().headers
    except RuntimeError:
        return Headers()


def _single_credential_header(headers: Headers, name: str) -> str:
    """Reject duplicate fields, including values combined by a proxy."""
    values = headers.getlist(name)
    if len(values) != 1 or "," in values[0]:
        return ""
    return values[0].strip()


def _has_shared_credentials(headers: Headers) -> bool:
    return "x-jira-email" in headers or "x-jira-api-token" in headers


def _unique_aliases(pairs: list[Tuple[str, Any]]) -> Dict[str, Any]:
    """Reject repeated JSON keys instead of silently keeping the last one."""
    aliases = dict(pairs)
    if len(aliases) != len(pairs):
        raise ValueError("duplicate alias")
    return aliases


def _https_origin(value: Any) -> str:
    """Return a normalized origin, or raise ValueError for anything else."""
    match = _HTTPS_ORIGIN.fullmatch(value) if isinstance(value, str) else None
    # Accessing port raises ValueError when it is out of range.
    if not match or urlparse(value).port == 0:
        raise ValueError("not an HTTPS origin")
    return match[1]


def _approved_sites() -> Dict[str, str]:
    """Read the operator's alias map. One unsafe entry rejects the whole map."""
    sites = json.loads(os.getenv("JIRA_SITE_URLS") or "{}", object_pairs_hook=_unique_aliases)
    if not isinstance(sites, dict) or not all(map(_SITE_ALIAS.fullmatch, sites)):
        raise ValueError("not an object with valid aliases")
    return {alias: _https_origin(url) for alias, url in sites.items()}


def _selected_site_url(headers: Headers) -> Optional[str]:
    """Resolve X-Jira-Site to an approved origin, or return None when it is absent.

    Raises ValueError with a message that is safe to return to the caller.
    """
    if "x-jira-site" not in headers:
        return None
    # Server defaults and OAuth tokens belong to one site and must not follow a selector.
    if not _has_shared_credentials(headers):
        raise ValueError("X-Jira-Site requires X-Jira-Email and X-Jira-API-Token.")
    try:
        sites = _approved_sites()
    except ValueError:
        logger.error("JIRA_SITE_URLS must be a JSON object that maps unique aliases to HTTPS origins")
        raise ValueError("X-Jira-Site is unavailable because the server's site map is invalid.") from None
    alias = _single_credential_header(headers, "x-jira-site")
    if alias not in sites:
        raise ValueError("X-Jira-Site must name exactly one configured site.")
    return sites[alias]


def browse_base_url() -> str:
    """Return the site for links built during this request, or an empty string."""
    try:
        site = _selected_site_url(_request_headers())
    except ValueError:
        return ""
    return (site or os.getenv("ATLASSIAN_API_URL", "")).rstrip("/")


def validate_prerequisites(
    token: Optional[str] = None,
    email: Optional[str] = None,
    url: Optional[str] = None,
) -> Tuple[bool, Dict[str, Any]]:
    """Validate required Jira credentials and reject placeholder URLs."""
    headers = _request_headers()
    shared = _has_shared_credentials(headers)
    if shared:
        # Treat the pair as one identity. Never fill a missing half from server defaults.
        email = _single_credential_header(headers, "x-jira-email")
        token = _single_credential_header(headers, "x-jira-api-token")
        if not email or ":" in email or not token:
            return False, {"error": "Provide exactly one valid X-Jira-Email and X-Jira-API-Token together."}
    try:
        url = _selected_site_url(headers) or url
    except ValueError as exc:
        return False, {"error": str(exc)}

    provider_header_token = headers.get("x-caipe-provider-token", "").strip()
    if not token and not provider_header_token and "x-caipe-provider-token" in headers:
        logger.error(
            "Caller-scoped Atlassian OAuth required but X-CAIPE-Provider-Token is missing."
        )
        return (
            False,
            {
                "error": (
                    "Atlassian account not connected. Connect Atlassian in CAIPE Credentials, "
                    "then start a new chat."
                )
            },
        )

    resolved_token = token or provider_header_token
    if not resolved_token:
        resolved_token = get_env()
    resolved_email = str(
        email or os.getenv("ATLASSIAN_EMAIL") or os.getenv("JIRA_EMAIL") or os.getenv("JIRA_USER") or ""
    )
    resolved_url = str(url or os.getenv("ATLASSIAN_API_URL") or os.getenv("JIRA_API_URL") or "")
    auth_scheme = "bearer" if provider_header_token and not token else "basic"

    if not resolved_token:
        logger.error("No API token available. Request cannot proceed.")
        return (
            False,
            {"error": "Token is required. Please set the ATLASSIAN_TOKEN environment variable."},
        )

    if not resolved_url:
        logger.error("No API URL available. Request cannot proceed.")
        return (
            False,
            {
                "error": (
                    "ATLASSIAN_API_URL is required. Please set the ATLASSIAN_API_URL "
                    "environment variable (e.g., https://your-domain.atlassian.net)."
                )
            },
        )

    if auth_scheme == "basic" and not resolved_email:
        logger.error("No email available. Request cannot proceed.")
        return (
            False,
            {"error": "ATLASSIAN_EMAIL is required. Please set the ATLASSIAN_EMAIL environment variable."},
        )

    _parsed = urlparse(resolved_url)
    if shared and (_parsed.scheme != "https" or not _parsed.hostname or _parsed.username is not None):
        return False, {"error": "Shared Jira credentials require an HTTPS Jira URL without user information."}
    _hostname = (_parsed.hostname or resolved_url).lower()
    if _hostname in ("example.com", "jira.example.com") or _hostname.endswith(".example.com"):
        logger.error(f"Invalid API URL detected: {resolved_url}. This appears to be a placeholder value.")
        return (
            False,
            {
                "error": (
                    f"Invalid ATLASSIAN_API_URL: '{resolved_url}'. Please set "
                    "ATLASSIAN_API_URL to your actual Jira instance URL "
                    "(e.g., https://your-domain.atlassian.net)."
                )
            },
        )

    return True, {"token": resolved_token, "email": resolved_email, "url": resolved_url, "auth_scheme": auth_scheme}


def _looks_like_jwt(value: str) -> bool:
    parts = value.split(".")
    return len(parts) == 3 and all(part.strip() for part in parts)


def get_env() -> Optional[str]:
    """Retrieve the Atlassian API token from request header or environment."""
    header_token = (
        get_request_token("ATLASSIAN_TOKEN")
        or get_request_token("ATLASSIAN_API_TOKEN")
        or get_request_token("JIRA_API_TOKEN")
        or get_request_token("JIRA_TOKEN")
    )
    if header_token:
        if _looks_like_jwt(header_token):
            logger.debug(
                "Skipping JWT-shaped Authorization header when resolving Atlassian API token"
            )
        else:
            return header_token

    for env_name in ("ATLASSIAN_TOKEN", "ATLASSIAN_API_TOKEN", "JIRA_API_TOKEN", "JIRA_TOKEN"):
        env_token = os.getenv(env_name)
        if env_token:
            return env_token

    logger.warning("ATLASSIAN_TOKEN is not set and no Authorization header provided.")
    return None


def _is_atlassian_gateway_url(url: str) -> bool:
    """Return True when ``url`` already targets the Atlassian API gateway."""
    return (urlparse(url).hostname or "").lower() == "api.atlassian.com"


async def resolve_oauth_base_url(token: str, timeout: int = 10) -> Optional[str]:
    """Resolve the Atlassian API gateway base URL for an OAuth (provider) token.

    Atlassian 3LO access tokens must be used against
    ``https://api.atlassian.com/ex/jira/<cloudId>`` rather than the site URL.
    The cloud id is read from an explicit ``ATLASSIAN_OAUTH_CLOUD_ID`` override
    when set, otherwise resolved from the accessible-resources endpoint and
    cached per token.

    Returns the gateway base URL, or ``None`` if it cannot be resolved (caller
    then falls back to the configured URL).
    """
    explicit_cloud_id = os.getenv("ATLASSIAN_OAUTH_CLOUD_ID")
    if explicit_cloud_id:
        return f"{ATLASSIAN_OAUTH_GATEWAY}/ex/jira/{explicit_cloud_id}"

    cache_key = hashlib.sha256(token.encode()).hexdigest()
    cached = _CLOUD_ID_CACHE.get(cache_key)
    now = time.monotonic()
    if cached and cached[1] > now:
        return f"{ATLASSIAN_OAUTH_GATEWAY}/ex/jira/{cached[0]}"

    try:
        async with httpx.AsyncClient(timeout=timeout) as resolver_client:
            response = await resolver_client.get(
                ATLASSIAN_ACCESSIBLE_RESOURCES_URL,
                headers={"Authorization": f"Bearer {token}", "Accept": "application/json"},
            )
    except Exception as exc:  # network/transport errors — fall back, don't crash the tool
        logger.error(f"jira: failed to resolve Atlassian cloud id: {exc}")
        return None

    if response.status_code != 200:
        logger.error(
            "jira: accessible-resources returned %s; cannot resolve cloud id for the OAuth token",
            response.status_code,
        )
        return None

    try:
        resources = response.json()
    except ValueError:
        logger.error("jira: accessible-resources response was not valid JSON")
        return None

    if not resources:
        logger.error("jira: OAuth token has no accessible Atlassian sites (empty accessible-resources)")
        return None

    # Most users have a single site. Multi-site users can pin one via
    # ATLASSIAN_OAUTH_CLOUD_ID.
    cloud_id = resources[0].get("id")
    if not cloud_id:
        logger.error("jira: accessible-resources entry missing an id")
        return None

    _CLOUD_ID_CACHE[cache_key] = (cloud_id, now + _CLOUD_ID_CACHE_TTL_S)
    if len(resources) > 1:
        logger.info(
            "jira: OAuth token has %d accessible sites; using the first (set ATLASSIAN_OAUTH_CLOUD_ID to pin)",
            len(resources),
        )
    return f"{ATLASSIAN_OAUTH_GATEWAY}/ex/jira/{cloud_id}"


async def make_api_request(
    path: str,
    method: str = "GET",
    token: Optional[str] = None,
    params: Dict[str, Any] = {},
    data: Dict[str, Any] = {},
    timeout: int = 30,
    expand: Optional[str] = None,
    order_by: Optional[str] = None,
) -> Tuple[bool, Dict[str, Any]]:
    """
    Make a request to the Jira API v3

    Args:
        path: API path to request (without base URL)
        method: HTTP method (default: GET)
        token: API token (defaults to environment variable)
        params: Query parameters for the request (optional)
        data: JSON data for POST/PATCH/PUT requests (optional)
        timeout: Request timeout in seconds (default: 30)
        expand: Fields to expand using v3 dot notation (optional)
        order_by: Field to order by with +/- prefix (optional)

    Returns:
        Tuple of (success, data) where data is either the response JSON or an error dict
    """
    # Return mock responses if in mock mode (except for user operations)
    if MCP_JIRA_MOCK_RESPONSE:
        # Don't mock user operations - always use real API for users
        is_user_operation = (
            "rest/api/3/user" in path or
            "rest/api/3/user/search" in path
        )

        if is_user_operation:
            logger.info(f"🎭 Mock mode: Skipping mock for user operation {method} {path} - using real API")
        else:
            logger.info(f"🎭 Mock mode: Returning mock response for {method} {path}")
            return _get_mock_response(path, method, params, data)

    logger.debug(f"Preparing {method} request to {path}")

    ok, prerequisites = validate_prerequisites(token=token)
    if not ok:
        return False, prerequisites
    token = str(prerequisites["token"])
    email = str(prerequisites["email"])
    url = str(prerequisites["url"])
    auth_scheme = str(prerequisites.get("auth_scheme") or "basic")

    # OAuth provider tokens must target the Atlassian API gateway, not the site
    # URL. If the configured URL is still a site URL, resolve the cloud id and
    # rewrite the base. Static API-token (Basic) requests keep the site URL.
    if auth_scheme == "bearer" and not _is_atlassian_gateway_url(url):
        oauth_base_url = await resolve_oauth_base_url(token, timeout=timeout)
        if oauth_base_url:
            logger.debug("jira: routing OAuth request to Atlassian gateway base URL")
            url = oauth_base_url
        else:
            logger.warning(
                "jira: could not resolve Atlassian gateway base URL for the OAuth token; "
                "falling back to the configured site URL (this will likely fail with 401). "
                "Set ATLASSIAN_OAUTH_CLOUD_ID or ensure the token has accessible resources."
            )

    if auth_scheme == "bearer":
        authorization = f"Bearer {token}"
    else:
        auth_str = f"{email}:{token}"
        encoded_auth = base64.b64encode(auth_str.encode()).decode()
        authorization = f"Basic {encoded_auth}"

    headers = {
        "Authorization": authorization,
        "Accept": "application/json",
        "Content-Type": "application/json"
    }

    # Add v3-specific parameters
    if expand:
        params["expand"] = expand
    if order_by:
        params["orderBy"] = order_by

    # DO NOT accidentally log headers that contain API tokens
    # logger.debug(f"Request headers: {headers}")
    logger.debug(f"Request parameters: {params}")
    if data:
        logger.debug(f"Request data: {data}")

    # Retry logic for transient errors
    max_retries = 2
    retry_delay = 1  # seconds

    url = f"{url.rstrip('/')}/{path.lstrip('/')}"
    for attempt in range(max_retries + 1):
        try:
            async with httpx.AsyncClient(timeout=timeout) as client:
                # Log only method + path. The full URL is built from the
                # credential-bearing prerequisites, so logging it risks leaking
                # the token (and CodeQL flags it as clear-text logging of a
                # secret). The request path alone is enough to debug routing and
                # never carries the token.
                logger.debug(f"Request: {method} {path}")

                if method == "GET":
                    response = await client.get(
                        url,
                        headers=headers,
                        params=params,
                    )
                elif method == "POST":
                    response = await client.post(
                        url,
                        headers=headers,
                        params=params,
                        json=data,
                    )
                elif method == "PUT":
                    response = await client.put(
                        url,
                        headers=headers,
                        params=params,
                        json=data,
                    )
                elif method == "PATCH":
                    response = await client.patch(
                        url,
                        headers=headers,
                        params=params,
                        json=data,
                    )
                elif method == "DELETE":
                    response = await client.delete(
                        url,
                        headers=headers,
                        params=params,
                    )
                else:
                    logger.error(f"Unsupported HTTP method: {method}")
                    return (False, {"error": f"Unsupported method: {method}"})


                logger.debug(f"Response status code: {response.status_code}")

                if response.status_code in [200, 201, 202, 204]:
                    if response.status_code == 204:
                        logger.debug("Request successful (204 No Content)")
                        return (True, {"status": "success"})
                    try:
                        return (True, response.json())
                    except ValueError:
                        logger.warning("Request successful but could not parse JSON response")
                        return (True, {"status": "success", "raw_response": response.text})
                else:
                    error_message = f"API request failed: {response.status_code}"
                    try:
                        error_data = response.json()
                        logger.error(f"Error details: {error_data}")

                        # Handle v3 error format
                        if "errorMessages" in error_data or "errors" in error_data:
                            return (False, {
                                "error": error_message,
                                "errorMessages": error_data.get("errorMessages", []),
                                "errors": error_data.get("errors", {}),
                                "status": response.status_code
                            })
                        else:
                            return (False, {"error": error_message, "details": error_data})
                    except ValueError:
                        logger.error(f"Error response (not JSON): {response.text[:200]}")
                        return (False, {"error": f"{error_message} - {response.text[:200]}"})

        except (httpx.NetworkError, httpx.RemoteProtocolError, httpx.ReadTimeout) as e:
            # Transient network errors that should be retried
            is_last_attempt = attempt == max_retries
            if is_last_attempt:
                logger.error(f"jira: Network communication error after {max_retries} retries: {str(e)}")
                return (False, {"error": "Jira is temporarily unavailable. Please try again in a moment."})
            else:
                logger.warning(f"jira: Network communication error: {str(e)} (attempt {attempt + 1}/{max_retries + 1}). Retrying...")
                await asyncio.sleep(retry_delay * (attempt + 1))  # Exponential backoff
                continue

        except httpx.HTTPStatusError as e:
            # HTTP errors like 503 Service Unavailable
            if e.response.status_code == 503:
                is_last_attempt = attempt == max_retries
                if is_last_attempt:
                    logger.error(f"jira: HTTP Error 503: Service unavailable after {max_retries} retries")
                    return (False, {"error": "Jira service is temporarily unavailable. Please try again later."})
                else:
                    logger.warning(f"jira: HTTP Error 503: Service unavailable (attempt {attempt + 1}/{max_retries + 1}). Retrying...")
                    await asyncio.sleep(retry_delay * (attempt + 1))
                    continue
            else:
                # Non-retryable HTTP errors
                logger.error(f"HTTP error: {str(e)}")
                return (False, {"error": f"HTTP error: {str(e)}"})

        except httpx.RequestError as e:
            # Other request errors
            logger.error(f"Request error: {str(e)}")
            return (False, {"error": f"Request error: {str(e)}"})

        except Exception as e:
            logger.error(f"Unexpected error: {str(e)}")
            return (False, {"error": f"Unexpected error: {str(e)}"})

    logger.error("Jira API request exhausted retry loop without returning a response.")
    return (False, {"error": "Jira API request failed without a response."})


def _get_mock_response(path: str, method: str, params: Dict, data: Dict) -> Tuple[bool, Dict[str, Any]]:
    """Generate mock responses based on the API path and method.

    Note: User operations (get_user, search_users) are NOT mocked and will use real API.
    """
    from mock.responses import (
        get_mock_issue,
        get_mock_created_issue,
        get_mock_search_results,
        get_mock_transitions,
        get_mock_worklog,
        get_mock_batch_create_response,
        get_mock_issue_link_types,
        get_mock_success_response,
    )

    # Comments (check before generic issue path since comment URLs contain issue path)
    if "/comment" in path:
        if method == "GET":
            if path.count("/") > 5:  # Getting a specific comment
                return (True, {
                    "id": "10000",
                    "body": {
                        "type": "doc",
                        "version": 1,
                        "content": [{"type": "paragraph", "content": [{"type": "text", "text": "Specific comment"}]}]
                    },
                    "author": {"displayName": "Test User"},
                    "created": "2024-01-01T12:00:00.000Z"
                })
            else:  # Getting all comments for an issue
                return (True, {
                    "comments": [
                        {
                            "id": "10000",
                            "body": {
                                "type": "doc",
                                "version": 1,
                                "content": [
                                    {
                                        "type": "paragraph",
                                        "content": [{"type": "text", "text": "First comment"}],
                                    }
                                ],
                            },
                            "author": {"displayName": "John Doe"},
                        },
                        {
                            "id": "10001",
                            "body": {
                                "type": "doc",
                                "version": 1,
                                "content": [
                                    {
                                        "type": "paragraph",
                                        "content": [{"type": "text", "text": "Second comment"}],
                                    }
                                ],
                            },
                            "author": {"displayName": "Jane Smith"},
                        }
                    ],
                    "total": 2
                })
        elif method == "POST":
            return (True, {
                "id": "10002",
                "body": {
                    "type": "doc",
                    "version": 1,
                    "content": [
                        {
                            "type": "paragraph",
                            "content": [{"type": "text", "text": "New comment"}],
                        }
                    ],
                },
                "author": {"displayName": "Current User"}
            })
        elif method == "PUT":
            return (True, {
                "id": "10000",
                "body": {
                    "type": "doc",
                    "version": 1,
                    "content": [
                        {
                            "type": "paragraph",
                            "content": [{"type": "text", "text": "Updated comment"}],
                        }
                    ],
                }
            })
        elif method == "DELETE":
            return (True, {})

    # Issue operations
    elif "rest/api/3/issue/" in path and method == "GET":
        if "/transitions" in path:
            issue_key = path.split("/issue/")[1].split("/")[0]
            return (True, get_mock_transitions(issue_key))
        elif "/worklog" in path:
            return (True, {"worklogs": [get_mock_worklog()]})
        else:
            issue_key = path.split("/issue/")[1].split("?")[0]
            return (True, get_mock_issue(issue_key))

    # Create issue
    elif path == "rest/api/3/issue" and method == "POST":
        project_key = data.get("fields", {}).get("project", {}).get("key", "PROJ")
        summary = data.get("fields", {}).get("summary", "Mock Issue")
        issue_type = data.get("fields", {}).get("issuetype", {}).get("name", "Task")
        return (True, get_mock_created_issue(project_key, summary, issue_type))

    # Batch create
    elif path == "rest/api/3/issue/bulk" and method == "POST":
        issues = data.get("issueUpdates", [])
        return (True, get_mock_batch_create_response(issues))

    # Search
    elif "rest/api/3/search" in path:
        jql = params.get("jql", "")
        max_results = params.get("maxResults", 50)
        return (True, get_mock_search_results(jql, max_results))

    # Transitions
    elif "/transitions" in path and method == "POST":
        return (True, {})

    # Worklog
    elif "/worklog" in path and method == "POST":
        return (True, get_mock_worklog())

    # Issue links
    elif "rest/api/3/issueLink" in path:
        if method == "POST":
            return (True, {})
        elif method == "DELETE":
            return (True, {})

    # Issue link types
    elif "rest/api/3/issueLinkType" in path:
        return (True, get_mock_issue_link_types())

    # Delete issue
    elif "rest/api/3/issue/" in path and method == "DELETE":
        return (True, {"status": "success"})

    # Boards - check sub-endpoints first before generic board
    elif "rest/agile/1.0/board" in path:
        # Board issues
        if "/issue" in path and method == "GET":
            return (True, {
                "issues": [
                    {"key": "PROJ-1", "fields": {"summary": "Issue 1", "status": {"name": "To Do"}}},
                    {"key": "PROJ-2", "fields": {"summary": "Issue 2", "status": {"name": "In Progress"}}}
                ],
                "total": 2
            })
        # Board sprints
        elif "/sprint" in path and method == "GET":
            return (True, {
                "values": [
                    {"id": 1, "name": "Sprint 1", "state": "active"},
                    {"id": 2, "name": "Sprint 2", "state": "future"}
                ],
                "total": 2
            })
        # Board epics
        elif "/epic" in path and method == "GET":
            return (True, {
                "values": [
                    {"id": 100, "key": "PROJ-100", "name": "Epic 1"},
                    {"id": 101, "key": "PROJ-101", "name": "Epic 2"}
                ],
                "total": 2
            })
        # Board versions
        elif "/version" in path and method == "GET":
            return (True, {
                "values": [
                    {"id": "10000", "name": "Version 1.0", "released": True},
                    {"id": "10001", "name": "Version 2.0", "released": False}
                ],
                "total": 2
            })
        # Board projects
        elif "/project" in path and method == "GET":
            return (True, {
                "values": [
                    {"id": "10000", "key": "PROJ", "name": "Project 1"},
                    {"id": "10001", "key": "PROJ2", "name": "Project 2"}
                ],
                "total": 2
            })
        # Board configuration
        elif "/configuration" in path and method == "GET":
            return (True, {
                "id": 1,
                "name": "Board 1",
                "type": "scrum",
                "columnConfig": {"columns": [{"name": "To Do"}, {"name": "In Progress"}, {"name": "Done"}]}
            })
        # Board backlog
        elif "/backlog" in path and method == "GET":
            return (True, {
                "issues": [
                    {"key": "PROJ-1", "fields": {"summary": "Backlog Issue 1", "status": {"name": "To Do"}}},
                    {"key": "PROJ-2", "fields": {"summary": "Backlog Issue 2", "status": {"name": "To Do"}}}
                ],
                "total": 2
            })
        elif method == "GET" and "/board/" in path:
            # Get single board (no sub-endpoint)
            parts = path.split("/board/")[1].split("/")
            board_id = parts[0].split("?")[0]
            # Only return board if there's no sub-endpoint
            if len(parts) == 1 or (len(parts) == 2 and parts[1] == ""):
                return (True, {
                    "id": int(board_id),
                    "name": f"Board {board_id}",
                    "type": "scrum",
                    "self": f"https://example.atlassian.net/rest/agile/1.0/board/{board_id}"
                })
        elif method == "GET":
            # List boards
            return (True, {
                "maxResults": 50,
                "startAt": 0,
                "total": 2,
                "isLast": True,
                "values": [
                    {"id": 1, "name": "Board 1", "type": "scrum"},
                    {"id": 2, "name": "Board 2", "type": "kanban"}
                ]
            })
        elif method == "POST":
            # Create board
            return (True, {
                "id": 123,
                "name": data.get("name", "New Board"),
                "type": data.get("type", "scrum"),
                "self": "https://example.atlassian.net/rest/agile/1.0/board/123"
            })
        elif method == "DELETE":
            return (True, {})

    # Sprints
    elif "rest/agile/1.0/sprint" in path:
        # Sprint issues
        if "/issue" in path and method == "GET":
            return (True, {
                "issues": [
                    {"key": "PROJ-1", "fields": {"summary": "Issue 1", "status": {"name": "In Progress"}}},
                    {"key": "PROJ-2", "fields": {"summary": "Issue 2", "status": {"name": "Done"}}}
                ],
                "total": 2
            })
        elif method == "GET" and "/sprint/" in path:
            # Get single sprint
            sprint_id = path.split("/sprint/")[1].split("/")[0].split("?")[0]
            return (True, {
                "id": int(sprint_id),
                "name": f"Sprint {sprint_id}",
                "state": "active",
                "boardId": 1
            })
        elif method == "POST":
            # Create sprint
            return (True, {
                "id": 456,
                "name": data.get("name", "New Sprint"),
                "state": "future",
                "boardId": data.get("originBoardId", 1)
            })
        elif method == "PUT":
            # Update sprint
            sprint_id = path.split("/sprint/")[1].split("?")[0]
            return (True, {
                "id": int(sprint_id),
                "name": data.get("name", f"Updated Sprint {sprint_id}"),
                "state": data.get("state", "active")
            })
        elif method == "DELETE":
            return (True, {})

    # Comments
    elif "/comment" in path:
        if method == "GET" and "/comment/" in path and "/comment" == path.split("/")[-1]:
            # Get single comment
            return (True, {
                "id": "10000",
                "body": "This is a comment",
                "author": {"displayName": "John Doe"}
            })
        elif method == "GET":
            # List comments
            return (True, {
                "comments": [
                    {"id": "10000", "body": "Comment 1"},
                    {"id": "10001", "body": "Comment 2"}
                ],
                "total": 2
            })
        elif method == "POST":
            # Add comment
            return (True, {
                "id": "10002",
                "body": data.get("body", "New comment")
            })
        elif method == "PUT":
            # Update comment
            comment_id = path.split("/comment/")[1].split("?")[0]
            return (True, {
                "id": comment_id,
                "body": data.get("body", "Updated comment")
            })
        elif method == "DELETE":
            return (True, {})

    # Filters
    elif "rest/api/3/filter" in path:
        if method == "GET" and "/filter/" in path:
            # Get single filter
            filter_id = path.split("/filter/")[1].split("/")[0].split("?")[0]
            return (True, {
                "id": filter_id,
                "name": f"Filter {filter_id}",
                "jql": "project = PROJ",
                "viewUrl": f"https://example.atlassian.net/issues/?filter={filter_id}"
            })
        elif method == "GET":
            # Search filters
            return (True, {
                "maxResults": 50,
                "startAt": 0,
                "total": 2,
                "isLast": True,
                "values": [
                    {"id": "12345", "name": "Filter 1", "jql": "project = PROJ"},
                    {"id": "12346", "name": "Filter 2", "jql": "project = TEST"}
                ]
            })
        elif method == "POST":
            # Create filter
            return (True, {
                "id": "12347",
                "name": data.get("name", "New Filter"),
                "jql": data.get("jql", ""),
                "viewUrl": "https://example.atlassian.net/issues/?filter=12347"
            })
        elif method == "PUT":
            # Update filter
            filter_id = path.split("/filter/")[1].split("?")[0]
            return (True, {
                "id": filter_id,
                "name": data.get("name", "Updated Filter"),
                "jql": data.get("jql", "")
            })
        elif method == "DELETE":
            return (True, {})

    # Backlogs
    elif "rest/agile/1.0/backlog" in path:
        return (True, {
            "issues": [
                {
                    "key": "PROJ-1",
                    "fields": {
                        "summary": "Backlog Issue 1",
                        "status": {"name": "To Do"},
                        "issuetype": {"name": "Story"},
                        "priority": {"name": "High"}
                    }
                },
                {
                    "key": "PROJ-2",
                    "fields": {
                        "summary": "Backlog Issue 2",
                        "status": {"name": "To Do"},
                        "issuetype": {"name": "Task"},
                        "priority": {"name": "Medium"}
                    }
                }
            ],
            "total": 2
        })

    # Default success for any other operation
    logger.warning(f"🎭 Mock mode: No specific mock for {method} {path}, returning generic success")
    return (True, get_mock_success_response())