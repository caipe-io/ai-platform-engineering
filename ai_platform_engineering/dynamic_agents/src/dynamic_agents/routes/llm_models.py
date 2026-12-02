"""Authenticated, bounded connection checks using the agent's native model factory."""

import asyncio
import ssl
import time
from typing import Any

import httpx
from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field

from dynamic_agents.auth.auth import get_user_context
from dynamic_agents.config import get_settings
from dynamic_agents.models import UserContext
from dynamic_agents.services.llm_clients import LLMConfigError, close_model_transports
from dynamic_agents.services.model_connections import ModelConnectionError, resolve_model

router = APIRouter(prefix="/llm-models", tags=["llm-models"])

_DIAGNOSTIC_MESSAGES = {
    "authentication": "Invalid or missing provider credentials.",
    "authorization": "The provider denied access. Check the credential's permissions.",
    "not_found": "The provider could not find the requested model or deployment.",
    "rate_limit": "The provider rate limit was reached. Try again shortly.",
    "timeout": "The provider did not respond before the connection test timed out.",
    "tls": "Could not verify the provider's TLS connection. Check the endpoint and certificate.",
    "connection": "Could not reach the provider. Check the endpoint and network connection.",
    "configuration": "Could not initialize the model. Check the connection settings.",
    "provider_error": "The provider rejected the connection.",
}


class ModelTestRequest(BaseModel):
    model_id: str | None = Field(default=None, max_length=1024)
    upstream_model_id: str | None = Field(default=None, max_length=512)
    draft: dict[str, Any] | None = Field(default=None, repr=False)


def diagnostic(error: Exception) -> dict[str, Any]:
    """Return an actionable diagnostic without exposing provider exception text."""
    status = getattr(error, "status_code", None)
    if isinstance(error, ModelConnectionError):
        category, message = ModelConnectionError.diagnostic(error.status_code)
    else:
        category = _provider_error_category(error, status)
        message = _DIAGNOSTIC_MESSAGES[category]
    result: dict[str, Any] = {"success": False, "category": category, "message": message}
    if isinstance(status, int):
        result["status_code"] = status
    return result


def _provider_error_category(error: Exception, status: int | None) -> str:
    chain = error
    for _ in range(5):
        if not chain.__cause__:
            break
        chain = chain.__cause__
    if isinstance(error, (TimeoutError, httpx.TimeoutException)) or "timeout" in type(error).__name__.lower():
        return "timeout"
    if isinstance(chain, ssl.SSLError) or "certificate" in str(error).lower():
        return "tls"
    if isinstance(error, httpx.RequestError) or "connection" in type(error).__name__.lower():
        return "connection"
    if isinstance(error, LLMConfigError) and status not in (401, 403):
        return "configuration"
    return {401: "authentication", 403: "authorization", 404: "not_found", 429: "rate_limit"}.get(status, "provider_error")


@router.post("/test")
async def test_model(request: ModelTestRequest, user: UserContext = Depends(get_user_context)) -> dict:
    started = time.monotonic()
    model = None
    try:
        async with asyncio.timeout(30):
            plan = await resolve_model(get_settings(), user, request.model_dump(exclude_none=True))
            if plan.provider in ("openai", "openai-compatible", "azure-openai", "anthropic-claude", "groq"):
                plan.parameters["max_retries"] = 0
            model = plan.instantiate(streaming=False)
            # Use a short bounded completion; no tool calls, agent, or registry writes.
            token_limit = {"max_output_tokens": 32} if plan.provider in ("google-gemini", "gcp-vertexai") else {"max_tokens": 32}
            response = await model.ainvoke("Reply only OK.", **token_limit)
            if not response.content and not (response.usage_metadata or {}).get("output_tokens") and response.response_metadata.get("finish_reason") != "length":
                result = {"success": False, "category": "invalid_response", "message": "The provider returned an empty completion."}
            else:
                result = {"success": True, "category": "success", "message": "Connected. The model returned a completion."}
    except Exception as error:
        result = diagnostic(error)
    finally:
        # Per-connection transports are owned by this short-lived model, never the shared deployment pool.
        if model is not None:
            await close_model_transports(model)
    result["elapsed_ms"] = round((time.monotonic() - started) * 1000)
    return result
