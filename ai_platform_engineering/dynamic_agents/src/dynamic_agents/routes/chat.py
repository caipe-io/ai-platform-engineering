"""Chat endpoint for Dynamic Agents with SSE streaming."""

import json
import logging
from contextlib import AsyncExitStack, aclosing
from typing import Any, AsyncGenerator, Literal
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import JSONResponse, Response, StreamingResponse
from llm_wrapper.providers import is_bedrock, normalize, supported_providers
from pydantic import BaseModel, Field, ValidationError

from dynamic_agents.auth.auth import get_user_context
from dynamic_agents.auth.authz import (
    require_agent_use_permission,
    require_autonomous_permission,
)
from dynamic_agents.auth.identity import get_verified_user
from dynamic_agents.auth.token_context import platform_chat_token
from dynamic_agents.config import get_settings
from dynamic_agents.log_config import conversation_id_var
from dynamic_agents.models import ChatRequest, ClientContext, DynamicAgentConfig, InputFile, UserContext
from dynamic_agents.services.app_context_prompt import app_context_scope
from dynamic_agents.services.execution_lease import NativeThreadBusyError, reserve_native_thread
from dynamic_agents.services.llm_clients import LLMConfigError
from dynamic_agents.services.model_capabilities import supports_reasoning_effort
from dynamic_agents.services.model_connections import resolve_registered_model
from dynamic_agents.services.mongo import MongoDBService, get_mongo_service
from dynamic_agents.services.platform_helper import (
    PlatformHelperAdmission,
    admit_platform_helper_turn,
    helper_navigation_scope,
)
from dynamic_agents.services.platform_helper_page import helper_page_scope
from dynamic_agents.services.platform_mcp import helper_proposal_scope
from dynamic_agents.services.platform_review import (
    PLATFORM_REVIEW_REQUIRED_MESSAGE,
    PLATFORM_REVIEW_TYPE,
    PlatformReviewResumeError,
)
from dynamic_agents.services.runtime_cache import (
    RuntimeCapacityError,
    RuntimeInitError,
    get_runtime_cache,
)
from dynamic_agents.services.stream_encoders import StreamEncoder, get_encoder
from dynamic_agents.services.structured_response import StructuredResponseError
from dynamic_agents.services.tool_call_recovery import ToolCallRecoveryError

logger = logging.getLogger(__name__)


async def _enforce_chat_authz(*, agent_id: str, user_sub: str | None, autonomous: bool) -> None:
    """Authorize a chat call.

    Every caller needs access to the selected agent. Autonomous calls also
    require the user to belong to at least one autonomous-enabled team.
    """
    await require_agent_use_permission(agent_id, delegated_user_sub=user_sub)
    if autonomous:
        await require_autonomous_permission(delegated_user_sub=user_sub)


# Fields that CANNOT be overridden via config_override
_REJECTED_OVERRIDE_FIELDS: set[str] = {
    "allowed_remote_agents",
    "builtin_tools",
    "datasource_ids",
    "rag_collection_ids",
    "interrupt_on",
    "subagents",
    "skill_pins",
    "app_context_prompt",
    "ui",
    "name",
    "description",
    "owner_id",
    "visibility",
    "shared_with_teams",
    "enabled",
    "is_system",
    "config_driven",
    "id",
    "_id",
    "created_at",
    "updated_at",
}


def _deep_merge(base: dict[str, Any], override: dict[str, Any]) -> dict[str, Any]:
    """Deep merge override into base dict. Override values win for scalars/lists.

    For nested dicts, recurse so partial overrides don't clobber sibling keys.
    """
    merged = base.copy()
    for key, value in override.items():
        if key in merged and isinstance(merged[key], dict) and isinstance(value, dict):
            merged[key] = _deep_merge(merged[key], value)
        else:
            merged[key] = value
    return merged


def apply_config_override(agent: DynamicAgentConfig, config_override: dict[str, Any]) -> DynamicAgentConfig:
    """Apply config_override to a DynamicAgentConfig, returning a new instance.

    Validates that only allowed fields are overridden and uses deep merge
    to avoid clobbering nested structures (e.g., backend.config).

    Raises:
        HTTPException(400): If rejected fields are present in the override.
        HTTPException(400): If allowed_tools override is not a subset of base.
    """
    rejected = _REJECTED_OVERRIDE_FIELDS & set(config_override.keys())
    if rejected:
        raise HTTPException(
            status_code=400,
            detail=f"config_override contains disallowed fields: {sorted(rejected)}",
        )

    # Validate allowed_tools subset constraint before merging
    if "allowed_tools" in config_override:
        _validate_allowed_tools_subset(agent.allowed_tools, config_override["allowed_tools"])

    # Convert agent to dict, deep merge, reconstruct
    agent_dict = agent.model_dump(by_alias=True)
    merged = _deep_merge(agent_dict, config_override)
    overridden = DynamicAgentConfig.model_validate(merged)
    original_policy = [
        entry for entry in agent.features.middleware if entry.type == "structured_response"
    ] if agent.features else []
    overridden_policy = [
        entry for entry in overridden.features.middleware if entry.type == "structured_response"
    ] if overridden.features else []
    if original_policy != overridden_policy:
        raise HTTPException(status_code=400, detail="config_override cannot change structured_response middleware")
    return overridden


def _validate_allowed_tools_subset(
    base: dict[str, list[str] | bool],
    override: dict[str, list[str] | bool],
) -> None:
    """Ensure override allowed_tools is a strict subset of base config.

    Rules:
    - Cannot add servers not in base
    - Cannot enable a server that is disabled (False) in base
    - Cannot add tools not in base's tool list (when base has a specific list)
    - Setting False (disable) is always allowed
    - True and [] mean all tools and require an unrestricted base configuration

    Raises:
        HTTPException(400): If override violates subset constraint.
    """
    if not isinstance(override, dict):
        return

    for server_id, override_val in override.items():
        if server_id not in base:
            raise HTTPException(
                status_code=400,
                detail=(
                    f"config_override.allowed_tools adds server '{server_id}' which is not configured on the base agent"
                ),
            )

        base_val = base[server_id]

        # Cannot re-enable a server that is explicitly disabled in base
        if base_val is False and override_val is not False:
            raise HTTPException(
                status_code=400,
                detail=(
                    f"config_override.allowed_tools enables server '{server_id}' "
                    f"which is disabled in the base agent config"
                ),
            )

        # Disabling is always fine
        if override_val is False:
            continue

        if override_val is True or override_val == []:
            if base_val is not True and base_val != []:
                raise HTTPException(status_code=400, detail="config_override cannot widen a tool list to all tools")
            continue

        # Override is a specific list — validate each tool
        if isinstance(override_val, list) and isinstance(base_val, list) and base_val:
            extra = set(override_val) - set(base_val)
            if extra:
                raise HTTPException(
                    status_code=400,
                    detail=(
                        f"config_override.allowed_tools['{server_id}'] includes tools "
                        f"not in base config: {sorted(extra)}"
                    ),
                )
        # override is list, base is True — any subset is fine (all tools available)


router = APIRouter(prefix="/chat", tags=["chat"])
GENERIC_AGENT_ERROR = "Agent execution failed. Check server logs for details."
CONVERSATION_BUSY_ERROR = "This conversation is active or owned by another runtime. Wait for it to finish or reconcile its session."
INVALID_RESPONSE_SCHEMA_ERROR = "Invalid structured response schema. Check the requested JSON Schema."
TOOL_CALL_RECOVERY_ERROR = "The model could not complete its response after retrying. Try a smaller request or increase the model's output token limit."


def _output_error_message(error: ToolCallRecoveryError | StructuredResponseError) -> str:
    if isinstance(error, StructuredResponseError):
        return INVALID_RESPONSE_SCHEMA_ERROR
    return TOOL_CALL_RECOVERY_ERROR


class RestartRuntimeRequest(BaseModel):
    """Request body for restarting agent runtime."""

    agent_id: str
    conversation_id: str


class ResumeStreamRequest(BaseModel):
    """Request body for resuming an interrupted stream."""

    agent_id: str
    conversation_id: str
    resume_data: str  # JSON string with type discriminator (form_input or tool_approval)
    protocol: str = Field("custom", pattern=r"^(custom|agui)$")
    trace_id: str | None = None
    client_context: ClientContext | None = None
    reasoning_effort: Literal["low", "medium", "high", "max"] | None = None
    config_override: dict | None = Field(
        None,
        description=(
            "Same config_override used in the original /stream/start call. "
            "Required to reconstruct the runtime with the correct checkpoint "
            "collection if it was evicted from cache. "
            "WARNING: This must exactly match the config_override from /stream/start. "
            "Passing a different override (e.g. different checkpoint_collection or "
            "backend config) will cause the agent to lose conversation context, "
            "since the runtime will be reconstructed against a different checkpoint store."
        ),
    )
    workflow_config_id: str | None = Field(
        None,
        description="Workflow config ID when resuming a workflow step (for delegated agent use).",
    )


def _with_reasoning_effort(
    agent: DynamicAgentConfig,
    requested: Literal["low", "medium", "high", "max"] | None,
) -> DynamicAgentConfig:
    """Apply a validated conversation override without mutating stored config."""
    if requested is None:
        return agent
    if not supports_reasoning_effort(agent.model.id, requested):
        raise HTTPException(
            status_code=400,
            detail=f"Model {agent.model.id!r} does not support configurable reasoning effort",
        )
    return agent.model_copy(
        update={
            "model": agent.model.model_copy(update={"reasoning_effort": requested})
        }
    )


def _is_scheduler_invoke(request: ChatRequest) -> bool:
    """Return whether a non-streaming invocation came from the cron runner."""
    if not request.client_context:
        return False
    return request.client_context.model_dump().get("source") == "scheduler"


async def _collect_invoke_response(
    *,
    runtime,
    request: ChatRequest,
    user: UserContext,
    agent: DynamicAgentConfig,
) -> dict | JSONResponse:
    """Run a non-streaming invocation and return its accumulated response."""
    encoder = get_encoder("custom")

    with app_context_scope(agent.app_context_prompt, request.client_context.model_dump() if request.client_context else None):
        async for _frame in runtime.stream(
            request.message,
            request.conversation_id,
            user.email,
            request.trace_id,
            encoder,
            files=request.files,
            turn_id=request.turn_id,
        ):
            pass

    interrupt = await runtime.has_pending_interrupt(request.conversation_id)
    if interrupt:
        return JSONResponse(
            status_code=400,
            content={
                "success": False,
                "error": (
                    "Agent requires human interaction which is not supported via the invoke endpoint. "
                    "Use the streaming chat endpoint or consider disabling tool approvals "
                    "and the user input tool for this agent."
                ),
                "interrupt_type": interrupt.get("type", "unknown"),
                "agent_id": agent.id,
                "conversation_id": request.conversation_id,
                "trace_id": request.trace_id,
            },
        )

    result = {
        "success": True,
        "content": encoder.get_accumulated_content(),
        "thinking": encoder.get_thinking_content() or None,
        "agent_id": agent.id,
        "conversation_id": request.conversation_id,
        "trace_id": request.trace_id,
    }

    structured_output = encoder.get_structured_output()
    if structured_output is not None:
        result["structured_output"] = structured_output
        result["structured_output_schema_id"] = encoder.get_structured_output_schema_id()
    return result


async def _generate_sse_events(
    agent_config: DynamicAgentConfig,
    mcp_servers: list,
    message: str,
    session_id: str,
    user: UserContext,
    encoder: StreamEncoder,
    trace_id: str | None = None,
    mongo: MongoDBService | None = None,
    client_context: ClientContext | None = None,
    files: list[InputFile] | None = None,
    turn_id: str | None = None,
) -> AsyncGenerator[str, None]:
    """Generate SSE events from agent streaming.

    The encoder handles all protocol-specific formatting. This function
    only orchestrates the runtime lifecycle and error handling.
    """
    # Set conversation context for logging
    conversation_id_var.set(session_id)

    cache = get_runtime_cache()

    # Set MongoDB service for subagent resolution
    if mongo:
        cache.set_mongo_service(mongo)

    try:
        # Get or create runtime with user context
        runtime = await cache.get_or_create(
            agent_config,
            mcp_servers,
            session_id,
            user=user,
            client_context=client_context,
        )

        # Stream response with trace_id for Langfuse tracing
        async with reserve_native_thread(mongo._db if mongo else None, agent_config, session_id, uuid4().hex):
            with (
                app_context_scope(agent_config.app_context_prompt, client_context.model_dump() if client_context else None),
                helper_proposal_scope(),
            ):
                async with aclosing(
                    runtime.stream(
                        message,
                        session_id,
                        user.email,
                        trace_id,
                        encoder,
                        files=files,
                        turn_id=turn_id,
                    )
                ) as frames:
                    async for frame in frames:
                        yield frame

    except RuntimeCapacityError as e:
        logger.warning(f"Agent runtime at capacity: {e}")
        for frame in encoder.on_run_error("This agent is at capacity right now. Please try again in a moment."):
            yield frame
    except RuntimeInitError as e:
        # If init failed because of a config problem (no LLM provider/model,
        # invalid provider, missing API key, etc.) we own the message — emit
        # the actionable LLMConfigError text instead of GENERIC_AGENT_ERROR
        # so the client surface (Slack/Webex/UI) can tell the operator what
        # to fix. Anything else falls through to the generic message.
        cause = e.cause
        if isinstance(cause, StructuredResponseError):
            logger.warning("Agent '%s' rejected the requested structured response schema", agent_config.name)
            for frame in encoder.on_run_error(INVALID_RESPONSE_SCHEMA_ERROR):
                yield frame
        elif isinstance(cause, LLMConfigError):
            logger.warning(
                f"Agent '{agent_config.name}' has invalid invocation configuration: {cause}"
            )
            for frame in encoder.on_run_error(str(cause)):
                yield frame
        else:
            logger.exception(
                f"Runtime init failed for agent '{agent_config.name}'"
            )
            for frame in encoder.on_run_error(GENERIC_AGENT_ERROR):
                yield frame
    except (ToolCallRecoveryError, StructuredResponseError) as exc:
        logger.warning("Agent output request failed for agent %s", agent_config.id)
        for frame in encoder.on_run_error(_output_error_message(exc)):
            yield frame
    except PlatformReviewResumeError as exc:
        for frame in encoder.on_run_error(str(exc), code=exc.code):
            yield frame
    except NativeThreadBusyError:
        logger.info("Native conversation is busy: %s", session_id)
        for frame in encoder.on_run_error(CONVERSATION_BUSY_ERROR, code="conversation_busy"):
            yield frame
    except Exception:
        logger.exception(f"Error streaming from agent '{agent_config.name}'")
        for frame in encoder.on_run_error(GENERIC_AGENT_ERROR):
            yield frame


@router.post("/platform-helper/stream", include_in_schema=False)
async def start_platform_helper(
    request: PlatformHelperAdmission,
    user: UserContext = Depends(get_verified_user),
    mongo: MongoDBService = Depends(get_mongo_service),
) -> StreamingResponse:
    """Redeem one same-origin browser turn and run the platform-owned agent."""
    if not get_settings().caipe_api_url:
        raise HTTPException(404, "The platform helper is unavailable.")
    turn = await admit_platform_helper_turn(mongo._db, request, user, platform_chat_token.get())
    assert user.sub is not None

    async def helper_frames() -> AsyncGenerator[str, None]:
        with (
            helper_navigation_scope(turn.navigation_targets),
            helper_page_scope(request.ticket if turn.page_id else None),
            helper_proposal_scope(),
        ):
            common = dict(
                agent_config=turn.agent_config(),
                mcp_servers=[],
                session_id=turn.session_id(user.sub),
                user=user,
                encoder=get_encoder("agui"),
                mongo=mongo,
            )
            if turn.resume_change_id:
                events = _generate_resume_sse_events(
                    **common,
                    resume_data=json.dumps({"type": PLATFORM_REVIEW_TYPE, "change_id": turn.resume_change_id}),
                )
            else:
                events = _generate_sse_events(
                    **common, message=turn.user_message(), files=list(turn.files) or None, turn_id=turn.turn_id,
                )
            async with aclosing(events) as frames:
                async for frame in frames:
                    yield frame

    return StreamingResponse(
        helper_frames(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


async def _autonomous_target(agent_id: str, user: UserContext, mongo: MongoDBService) -> DynamicAgentConfig:
    """After authorization, check target metadata without starting a run or fetching secrets."""
    incompatible = HTTPException(status_code=422, detail={"code": "autonomous_target_incompatible"})
    try:
        agent = mongo.get_agent(agent_id)
        if not agent or not agent.enabled or not agent.model.id.strip() or not agent.model.provider.strip():
            raise incompatible
        plan = await resolve_registered_model(get_settings(), user, mongo, agent.model.id, metadata_only=True)
        provider = plan.provider if plan else agent.model.provider
        if normalize(provider) not in supported_providers() and not is_bedrock(provider):
            raise incompatible
    except (ValidationError, LLMConfigError) as exc:
        raise incompatible from exc
    return agent


class AutonomousTargetCheck(BaseModel):
    agent_id: str = Field(min_length=1)


@router.post("/autonomous-target", status_code=204)
async def check_autonomous_target(
    request: AutonomousTargetCheck,
    user: UserContext = Depends(get_user_context),
    mongo: MongoDBService = Depends(get_mongo_service),
) -> Response:
    """Validate a historical target as its task owner before restoring a version."""
    await _enforce_chat_authz(agent_id=request.agent_id, user_sub=user.sub, autonomous=True)
    await _autonomous_target(request.agent_id, user, mongo)
    return Response(status_code=204)


@router.post("/stream/start")
async def chat_start_stream(
    request: ChatRequest,
    user: UserContext = Depends(get_user_context),
    mongo: MongoDBService = Depends(get_mongo_service),
) -> StreamingResponse:
    """Start streaming a chat response from a dynamic agent.

    Uses Server-Sent Events (SSE) for real-time streaming.

    Body field ``protocol`` selects the wire format:
        - "custom" (default): legacy SSE event types
        - "agui": AG-UI protocol

    Events depend on the selected protocol. With protocol=custom:
    - content: Streaming text chunks
    - tool_start: Tool invocation started
    - tool_end: Tool invocation completed
    - input_required: Agent requests user input via form (HITL)
    - warning: Non-fatal issue
    - error: Unrecoverable error
    - done: Streaming complete

    If the agent calls request_user_input, streaming will end with an
    input_required event. Use /stream/resume to continue after user input.
    """
    # Set conversation context for logging
    conversation_id_var.set(request.conversation_id)

    await _enforce_chat_authz(
        agent_id=request.agent_id,
        user_sub=getattr(user, "sub", None),
        autonomous=getattr(request, "autonomous", False),
    )

    agent = await _autonomous_target(request.agent_id, user, mongo) if request.autonomous else mongo.get_agent(request.agent_id)
    if not agent:
        raise HTTPException(status_code=404, detail="Agent not found")

    # Apply config_override if provided (deep merge, validated)
    if request.config_override:
        agent = apply_config_override(agent, request.config_override)
    agent = _with_reasoning_effort(agent, request.reasoning_effort)

    # Get MCP servers for this agent and its subagents
    mcp_servers = mongo.get_agent_mcp_servers(agent)

    logger.info(
        f"[chat] Starting chat request: "
        f"agent='{agent.name}', user={user.email}, "
        f"provider={agent.model.provider}, model={agent.model.id}, "
        f"mcp_servers={len(mcp_servers)}, "
        f"protocol={request.protocol}, "
        f"config_override={request.config_override}, "
        f"trace_id={request.trace_id or 'auto'}"
    )

    encoder = get_encoder(request.protocol)

    return StreamingResponse(
        _generate_sse_events(
            agent_config=agent,
            mcp_servers=mcp_servers,
            message=request.message,
            session_id=request.conversation_id,
            user=user,
            encoder=encoder,
            trace_id=request.trace_id,
            mongo=mongo,
            client_context=request.client_context,
            files=request.files,
            turn_id=request.turn_id,
        ),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",  # Disable nginx buffering
        },
    )


async def _generate_resume_sse_events(
    agent_config: DynamicAgentConfig,
    mcp_servers: list,
    session_id: str,
    user: UserContext,
    resume_data: str,
    encoder: StreamEncoder,
    trace_id: str | None = None,
    mongo: MongoDBService | None = None,
    client_context: ClientContext | None = None,
) -> AsyncGenerator[str, None]:
    """Generate SSE events from agent resume streaming.

    The encoder handles all protocol-specific formatting.
    """
    # Set conversation context for logging
    conversation_id_var.set(session_id)

    cache = get_runtime_cache()

    # Set MongoDB service for subagent resolution
    if mongo:
        cache.set_mongo_service(mongo)

    try:
        # Get or create runtime with user context
        runtime = await cache.get_or_create(
            agent_config,
            mcp_servers,
            session_id,
            user=user,
            client_context=client_context,
        )

        # Resume streaming with form data
        async with reserve_native_thread(mongo._db if mongo else None, agent_config, session_id, uuid4().hex):
            with (
                app_context_scope(agent_config.app_context_prompt, client_context.model_dump() if client_context else None),
                helper_proposal_scope(),
            ):
                async with aclosing(runtime.resume(session_id, user.email, resume_data, trace_id, encoder)) as frames:
                    async for frame in frames:
                        yield frame

    except RuntimeCapacityError as e:
        logger.warning(f"Agent runtime at capacity: {e}")
        for frame in encoder.on_run_error("This agent is at capacity right now. Please try again in a moment."):
            yield frame
    except RuntimeInitError as exc:
        logger.warning("Agent resume initialization failed: %s", type(exc.cause).__name__)
        message = GENERIC_AGENT_ERROR
        if isinstance(exc.cause, StructuredResponseError):
            message = INVALID_RESPONSE_SCHEMA_ERROR
        elif isinstance(exc.cause, LLMConfigError):
            message = str(exc.cause)
        for frame in encoder.on_run_error(message):
            yield frame
    except (ToolCallRecoveryError, StructuredResponseError) as exc:
        logger.warning("Agent output request failed for agent %s", agent_config.id)
        for frame in encoder.on_run_error(_output_error_message(exc)):
            yield frame
    except PlatformReviewResumeError as exc:
        for frame in encoder.on_run_error(str(exc), code=exc.code):
            yield frame
    except NativeThreadBusyError:
        logger.info("Native conversation is busy: %s", session_id)
        for frame in encoder.on_run_error(CONVERSATION_BUSY_ERROR, code="conversation_busy"):
            yield frame
    except Exception:
        logger.exception(f"Error resuming stream for agent '{agent_config.name}'")
        for frame in encoder.on_run_error(GENERIC_AGENT_ERROR):
            yield frame


@router.post("/stream/resume")
async def chat_resume_stream(
    request: ResumeStreamRequest,
    user: UserContext = Depends(get_user_context),
    mongo: MongoDBService = Depends(get_mongo_service),
) -> StreamingResponse:
    """Resume an interrupted stream after user provides input or approval.

    Called after the agent emitted an input_required event. The resume_data
    should be a JSON string with a type discriminator:
    - {"type": "form_input", "values": {...}} for form submissions
    - {"type": "form_input", "dismissed": true} for form dismissals
    - {"type": "tool_approval", "decision": "approve"|"reject"|"edit", ...}
    - {"type": "platform_change", "change_id": "..."} for a decided platform proposal

    Body field ``protocol`` selects the wire format:
        - "custom" (default): legacy SSE event types
        - "agui": AG-UI protocol

    Events depend on the selected protocol. See /stream/start for details.
    """
    # Set conversation context for logging
    conversation_id_var.set(request.conversation_id)

    await _enforce_chat_authz(
        agent_id=request.agent_id,
        user_sub=getattr(user, "sub", None),
        autonomous=getattr(request, "autonomous", False),
    )

    # Get agent config after the runtime policy check passes.
    agent = mongo.get_agent(request.agent_id)
    if not agent:
        raise HTTPException(status_code=404, detail="Agent not found")

    # Apply config_override if provided (same as /stream/start)
    if request.config_override:
        agent = apply_config_override(agent, request.config_override)
    agent = _with_reasoning_effort(agent, request.reasoning_effort)

    # Get MCP servers for this agent and its subagents
    mcp_servers = mongo.get_agent_mcp_servers(agent)

    logger.info(
        f"[chat] Resuming stream: agent='{agent.name}', user={user.email}, "
        f"protocol={request.protocol}, "
        f"config_override={request.config_override}, "
        f"trace_id={request.trace_id or 'auto'}"
    )

    encoder = get_encoder(request.protocol)

    return StreamingResponse(
        _generate_resume_sse_events(
            agent_config=agent,
            mcp_servers=mcp_servers,
            session_id=request.conversation_id,
            user=user,
            resume_data=request.resume_data,
            encoder=encoder,
            trace_id=request.trace_id,
            mongo=mongo,
            client_context=request.client_context,
        ),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",  # Disable nginx buffering
        },
    )


@router.post("/invoke")
async def chat_invoke(
    request: ChatRequest,
    user: UserContext = Depends(get_user_context),
    mongo: MongoDBService = Depends(get_mongo_service),
) -> dict:
    """Non-streaming chat invocation (for simple integrations).

    Returns the complete response after processing.
    """
    # Set conversation context for logging
    conversation_id_var.set(request.conversation_id)

    await _enforce_chat_authz(
        agent_id=request.agent_id,
        user_sub=getattr(user, "sub", None),
        autonomous=getattr(request, "autonomous", False),
    )

    # Get agent config after the runtime policy check passes.
    agent = mongo.get_agent(request.agent_id)
    if not agent:
        raise HTTPException(status_code=404, detail="Agent not found")

    # Apply config_override if provided (deep merge, validated)
    if request.config_override:
        agent = apply_config_override(agent, request.config_override)

    agent = _with_reasoning_effort(agent, request.reasoning_effort)

    # Get MCP servers for this agent and its subagents
    mcp_servers = mongo.get_agent_mcp_servers(agent)

    settings = get_settings()
    persist_history = settings.invoke_persist_history

    logger.info(
        f"Invoke request: agent={agent.name}, user={user.email}, "
        f"trace_id={request.trace_id or 'auto'}, persist_history={persist_history}"
    )

    cache = get_runtime_cache()
    cache.set_mongo_service(mongo)

    try:
        if _is_scheduler_invoke(request):
            async with cache.persistent(
                agent,
                mcp_servers,
                request.conversation_id,
                user=user,
                client_context=request.client_context,
            ) as runtime:
                async with reserve_native_thread(mongo._db, agent, request.conversation_id, uuid4().hex):
                    return await _collect_invoke_response(runtime=runtime, request=request, user=user, agent=agent)

        async with AsyncExitStack() as stack:
            if persist_history:
                await stack.enter_async_context(reserve_native_thread(mongo._db, agent, request.conversation_id, uuid4().hex))
                runtime = await cache.get_or_create(
                    agent,
                    mcp_servers,
                    request.conversation_id,
                    user=user,
                    client_context=request.client_context,
                )
            else:
                runtime = await stack.enter_async_context(
                    cache.ephemeral(
                        agent,
                        mcp_servers,
                        request.conversation_id,
                        user=user,
                        client_context=request.client_context,
                    )
                )

            return await _collect_invoke_response(
                runtime=runtime,
                request=request,
                user=user,
                agent=agent,
            )

    except PlatformReviewResumeError:
        return JSONResponse(
            status_code=409,
            content={"success": False, "error": PLATFORM_REVIEW_REQUIRED_MESSAGE, "code": "platform_review_required"},
        )
    except NativeThreadBusyError:
        return JSONResponse(status_code=409, content={"success": False, "error": "Conversation is active or owned by another runtime"})
    except RuntimeInitError as exc:
        schema_error = isinstance(exc.cause, StructuredResponseError)
        logger.warning("Agent invocation initialization failed: %s", type(exc.cause).__name__)
        return JSONResponse(
            status_code=422 if schema_error else 500,
            content={
                "success": False,
                "error": INVALID_RESPONSE_SCHEMA_ERROR if schema_error else GENERIC_AGENT_ERROR,
                "agent_id": agent.id,
                "conversation_id": request.conversation_id,
                "trace_id": request.trace_id,
            },
        )
    except RuntimeCapacityError as e:
        logger.warning(f"Agent runtime at capacity for invoke: {e}")
        return JSONResponse(
            status_code=503,
            content={
                "success": False,
                "error": "This agent is at capacity right now. Please try again in a moment.",
                "agent_id": agent.id,
                "conversation_id": request.conversation_id,
                "trace_id": request.trace_id,
            },
        )
    except (ToolCallRecoveryError, StructuredResponseError) as exc:
        logger.warning("Agent output request failed for agent %s", agent.id)
        return JSONResponse(
            status_code=422,
            content={
                "success": False,
                "error": _output_error_message(exc),
                "agent_id": agent.id,
                "conversation_id": request.conversation_id,
                "trace_id": request.trace_id,
            },
        )
    except Exception:
        logger.exception(f"Error invoking agent '{agent.name}'")
        return JSONResponse(
            status_code=500,
            content={
                "success": False,
                "error": GENERIC_AGENT_ERROR,
                "agent_id": agent.id,
                "conversation_id": request.conversation_id,
                "trace_id": request.trace_id,
            },
        )


@router.post("/restart-runtime")
async def restart_runtime(
    request: RestartRuntimeRequest,
    user: UserContext = Depends(get_user_context),
    mongo: MongoDBService = Depends(get_mongo_service),
) -> dict:
    """Restart the agent runtime by invalidating the cache.

    This forces the agent to reconnect to MCP servers on the next message.
    Useful when MCP servers come back online after being unavailable.
    """
    # Set conversation context for logging
    conversation_id_var.set(request.conversation_id)

    # Get agent config to verify it exists (access control is handled by the gateway)
    agent = mongo.get_agent(request.agent_id)
    if not agent:
        raise HTTPException(status_code=404, detail="Agent not found")

    # Invalidate the runtime cache
    cache = get_runtime_cache()
    invalidated = await cache.invalidate(request.agent_id, request.conversation_id)

    logger.info(f"Runtime restart requested: agent={agent.name}, user={user.email}, invalidated={invalidated}")

    return {
        "success": True,
        "invalidated": invalidated,
        "agent_id": request.agent_id,
        "conversation_id": request.conversation_id,
    }


class CancelStreamRequest(BaseModel):
    """Request body for cancelling an active stream."""

    agent_id: str
    conversation_id: str


@router.post("/stream/cancel")
async def cancel_stream(
    request: CancelStreamRequest,
    user: UserContext = Depends(get_user_context),
    mongo: MongoDBService = Depends(get_mongo_service),
) -> dict:
    """Cancel an active streaming request.

    This sets a cancellation flag that causes the stream to exit gracefully
    at the next chunk boundary. The stream will close without emitting
    further events.
    """
    # Set conversation context for logging
    conversation_id_var.set(request.conversation_id)

    logger.info(f"[cancel] Cancel request received: agent={request.agent_id}, user={user.email}")

    # Get agent config to verify it exists (access control is handled by the gateway)
    agent = mongo.get_agent(request.agent_id)
    if not agent:
        raise HTTPException(status_code=404, detail="Agent not found")

    # Cancel the stream via the runtime cache
    cache = get_runtime_cache()
    cancelled = cache.cancel_stream(request.agent_id, request.conversation_id)

    logger.info(f"[cancel] Cancel result: agent={agent.name}, user={user.email}, cancelled={cancelled}")

    return {
        "success": True,
        "cancelled": cancelled,
        "agent_id": request.agent_id,
        "conversation_id": request.conversation_id,
    }
