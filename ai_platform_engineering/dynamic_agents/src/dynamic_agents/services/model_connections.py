"""Resolve model-scoped credentials for tests and agent graphs through one boundary."""

import asyncio
import re
from dataclasses import dataclass, field
from typing import Any

import httpx

from dynamic_agents.auth.token_context import current_user_token
from dynamic_agents.config import Settings
from dynamic_agents.models import UserContext
from dynamic_agents.services.credential_exchange import CredentialExchangeClient
from dynamic_agents.services.llm_clients import LLMConfigError, get_llm
from dynamic_agents.services.mongo import MongoDBService


@dataclass
class ResolvedModel:
    model_id: str
    provider: str
    revision: str
    parameters: dict[str, Any] = field(default_factory=dict, repr=False)
    instances: list[Any] = field(default_factory=list, repr=False)

    def instantiate(self, reasoning_effort: Any = None, streaming: bool | None = None) -> Any:
        model = get_llm(self.provider, self.model_id, reasoning_effort, streaming=streaming,
                        provider_options=self.parameters or None)
        self.instances.append(model)
        return model


class ModelConnectionError(LLMConfigError):
    """Failure while resolving a saved model through the credential broker."""

    def __init__(self, status_code: int | None = None) -> None:
        self.status_code = status_code
        _, message = self.diagnostic(status_code)
        super().__init__(message)

    @staticmethod
    def diagnostic(status_code: int | None) -> tuple[str, str]:
        if status_code is None:
            return "connection", "The model credential service could not be reached."
        if status_code in (401, 403):
            category = "authentication" if status_code == 401 else "authorization"
            return category, "Model or saved credential access was denied. Check your access to the saved connection."
        if status_code == 429:
            return "rate_limit", "The model credential service is rate limiting requests. Try again shortly."
        return "configuration", "The saved model connection is unavailable. Check its credentials and runtime configuration."


def broker(settings: Settings, user: UserContext | None) -> CredentialExchangeClient:
    token = current_user_token.get() or ((user.obo_jwt or user.access_token) if user else None)
    if not settings.credential_api_url or not token:
        raise LLMConfigError("Saved model connections require the credential API and an authenticated caller.")
    return CredentialExchangeClient(base_url=settings.credential_api_url,
                                    audience=settings.credential_service_audience,
                                    token_provider=lambda: token)


async def resolve_model(settings: Settings, user: UserContext | None, payload: dict[str, Any]) -> ResolvedModel:
    """Authorization is evaluated for the current invocation, including metadata checks."""
    try:
        plan = await broker(settings, user).resolve_llm_model(payload)
    except httpx.HTTPStatusError as exc:
        raise ModelConnectionError(exc.response.status_code) from None
    except httpx.RequestError:
        raise ModelConnectionError() from None
    return ResolvedModel(model_id=plan["model_id"], provider=plan["provider"],
                         revision=plan["revision"], parameters=plan.get("parameters", {}))


async def resolve_registered_model(settings: Settings, user: UserContext | None,
                                   mongo: MongoDBService | None, model_id: str,
                                   *, metadata_only: bool = False) -> ResolvedModel | None:
    # Keep environment-only deployments working without the optional credential service.
    # A registered connection always fails closed; never reinterpret its registry ID as an upstream ID.
    connection_id = bool(re.fullmatch(r"[0-9a-fA-F-]{36}-[0-9a-f]{16}", model_id))
    if not model_id or mongo is None:
        if connection_id:
            raise LLMConfigError("The saved model registry is unavailable.")
        return None
    try:
        record = await asyncio.to_thread(mongo.get_llm_model, model_id)
    except RuntimeError:
        if connection_id:
            raise LLMConfigError("The saved model registry is unavailable.") from None
        return None
    if not isinstance(record, dict) or not record.get("connection_id"):
        if connection_id:
            raise LLMConfigError("The saved model connection was removed or is unavailable.")
        return None
    return await resolve_model(settings, user, {"model_id": model_id, "metadata_only": metadata_only})
