"""Standalone Harness Engine FastAPI application."""

from __future__ import annotations

import asyncio
import base64
import hmac
import json
import logging
import re
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Annotated

import uvicorn
from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request, status
from fastapi.responses import JSONResponse, StreamingResponse
from pymongo.errors import PyMongoError

from harness_engine.adapters import AgentCoreAdapter, ClaudeSDKAdapter
from harness_engine.adapters.base import HarnessAdapter
from harness_engine.adapters.claude_remote import RemoteClaudeSDKAdapter
from harness_engine.adapters.deep_agents import DeepAgentsAdapter
from harness_engine.brokers import DefaultPromptCompiler
from harness_engine.config import Settings
from harness_engine.coordinator import AgentNotRunnableError, RunCoordinator
from harness_engine.models import (
    TERMINAL_RUN_STATUSES,
    AgentRecord,
    AgentVersion,
    CancelActiveRunRequest,
    ClearAgentSessionRequest,
    ConnectAgentCoreRequest,
    CreateClaudeProfileRequest,
    CreateRunRequest,
    EventPage,
    ExecutionIdentity,
    HarnessDescriptor,
    LookupRunRequest,
    RegisteredAgentCoreProfile,
    RegisteredClaudeProfile,
    RunRecord,
    SaveAgentRequest,
    ValidateAgentDraftRequest,
)
from harness_engine.provisioning import (
    AgentCoreHarnessProvisioner,
    ProviderProvisioningError,
)
from harness_engine.registry import HarnessNotFoundError, HarnessRegistry
from harness_engine.repository import (
    InMemoryRunRepository,
    MongoRunRepository,
    ReplayGapError,
    RevisionConflictError,
    RunAdmissionError,
    RunRepository,
)
from harness_engine.sessions import CAIPEAgentSessionManager

logger = logging.getLogger(__name__)


def _repository(settings: Settings) -> RunRepository:
    if settings.storage_backend == "mongodb":
        return MongoRunRepository(
            settings.mongodb_uri, settings.mongodb_database, settings.event_retention_seconds
        )
    return InMemoryRunRepository()


def create_app(
    *,
    settings: Settings | None = None,
    repository: RunRepository | None = None,
    adapters: list[HarnessAdapter] | None = None,
    agentcore_provisioner: AgentCoreHarnessProvisioner | None = None,
) -> FastAPI:
    resolved_settings = settings or Settings()
    resolved_repository = repository or _repository(resolved_settings)
    resolved_adapters = adapters or [
        AgentCoreAdapter(
            resolved_settings, resource_repository=resolved_repository
        ),
        ClaudeSDKAdapter(resolved_settings),
        RemoteClaudeSDKAdapter(resolved_settings),
        RemoteClaudeSDKAdapter(resolved_settings, claude_acp=True),
        RemoteClaudeSDKAdapter(resolved_settings, claude_cli_acp=True),
    ]
    if adapters is None and resolved_settings.deep_agents_enabled:
        resolved_adapters.append(DeepAgentsAdapter())
    resolved_agentcore_provisioner = (
        agentcore_provisioner or AgentCoreHarnessProvisioner(resolved_settings)
    )
    registry = HarnessRegistry(resolved_adapters)
    session_manager = CAIPEAgentSessionManager(
        resolved_repository,
        registry,
        resolved_settings.internal_token.encode(),
    )
    coordinator = RunCoordinator(
        resolved_repository,
        registry,
        session_manager,
        DefaultPromptCompiler(),
    )
    for adapter in resolved_adapters:
        if isinstance(adapter, DeepAgentsAdapter):
            adapter.runtime.configure_subagent_dispatch(coordinator, resolved_repository)

    profile_refresh_lock = asyncio.Lock()

    async def refresh_operator_profiles() -> None:
        # Keep the read inside the lock so an older snapshot cannot replace a
        # newer profile catalog after concurrent publication.
        async with profile_refresh_lock:
            claude_profiles = await resolved_repository.list_claude_profiles()
            for adapter in resolved_adapters:
                if isinstance(adapter, (ClaudeSDKAdapter, RemoteClaudeSDKAdapter)):
                    adapter.set_registered_profiles(claude_profiles)
            profiles = await resolved_repository.list_agentcore_profiles()
            targets = {profile.profile_id: profile.target for profile in profiles}
            for adapter in resolved_adapters:
                if isinstance(adapter, AgentCoreAdapter):
                    adapter.set_registered_profiles(targets)
            resolved_agentcore_provisioner.set_registered_profiles(targets)

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        resolved_settings.require_private_token()
        await resolved_repository.initialize()
        await refresh_operator_profiles()
        yield
        await coordinator.shutdown()
        for adapter in resolved_adapters:
            if isinstance(adapter, DeepAgentsAdapter):
                await adapter.close()
        await resolved_repository.close()

    app = FastAPI(title="CAIPE Harness Engine", version="0.2.0", lifespan=lifespan)
    app.state.settings = resolved_settings
    app.state.repository = resolved_repository
    app.state.registry = registry
    app.state.session_manager = session_manager
    app.state.coordinator = coordinator
    app.state.agentcore_provisioner = resolved_agentcore_provisioner

    async def caller_subject(
        request: Request,
        authorization: Annotated[str | None, Header()] = None,
        x_harness_engine_subject: Annotated[str | None, Header()] = None,
    ) -> str:
        expected = f"Bearer {resolved_settings.internal_token}"
        if resolved_settings.internal_token == "local-development-only" or not authorization or not hmac.compare_digest(authorization, expected):
            raise HTTPException(
                status.HTTP_401_UNAUTHORIZED, "Invalid internal service credential"
            )
        if not x_harness_engine_subject:
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Missing caller subject")
        read_conversation = request.headers.get("x-harness-read-conversation")
        read_agent = request.headers.get("x-harness-read-agent")
        if read_conversation is not None or read_agent is not None:
            permitted = (request.method == "GET" and request.url.path.startswith("/api/v1/runs/")) or (
                request.method == "POST" and request.url.path == "/api/v1/sessions/lookup"
            )
            if not read_conversation or not read_agent or not permitted:
                raise HTTPException(status.HTTP_403_FORBIDDEN, "Conversation read scope cannot mutate execution")
        # Each replica reads immutable connections before accepting new work.
        # Event replay does not depend on refreshing the provider catalog.
        if request.url.path in {
            "/api/v1/harnesses", "/api/v1/agent-drafts/validate",
            "/api/v1/runs", "/api/v1/admin/agentcore-connections", "/api/v1/admin/operator-profiles",
        } or (request.method == "PUT" and request.url.path.startswith("/api/v1/agents/")):
            try:
                await refresh_operator_profiles()
            except (PyMongoError, ValueError) as exc:
                logger.error("Operator profile catalog could not be loaded (%s)", type(exc).__name__)
                raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "Operator profiles could not be loaded") from exc
        return x_harness_engine_subject

    @app.get("/api/v1/admin/operator-profiles")
    async def operator_profiles(
        subject: str = Depends(caller_subject),
        x_harness_engine_admin: Annotated[str | None, Header()] = None,
    ) -> dict[str, object]:
        if x_harness_engine_admin != "true":
            raise HTTPException(403, "Platform administrator required")
        async def describe(adapter: ClaudeSDKAdapter | RemoteClaudeSDKAdapter) -> HarnessDescriptor:
            descriptor = adapter.descriptor
            if isinstance(adapter, RemoteClaudeSDKAdapter):
                models = await adapter.deployment_models(subject)
                descriptor = descriptor.model_copy(update={"profiles": [
                    p.model_copy(update={"model": models[p.id]}) if p.id in models else p
                    for p in descriptor.profiles
                ]})
            return descriptor

        descriptors = await asyncio.gather(*(describe(adapter) for adapter in resolved_adapters
                                            if isinstance(adapter, (ClaudeSDKAdapter, RemoteClaudeSDKAdapter))))
        return {"success": True, "data": {
            "profiles": await resolved_repository.list_claude_profiles(), "harnesses": descriptors,
        }}

    @app.post("/api/v1/admin/operator-profiles", status_code=201)
    async def create_operator_profile(
        body: CreateClaudeProfileRequest,
        subject: str = Depends(caller_subject),
        x_harness_engine_admin: Annotated[str | None, Header()] = None,
    ) -> dict[str, object]:
        if x_harness_engine_admin != "true":
            raise HTTPException(403, "Platform administrator required")
        try:
            base = registry.profile(body.harness_id, body.base_profile_id)
            existing = registry.profile(body.harness_id, body.profile_id)
        except HarnessNotFoundError as exc:
            raise HTTPException(400, "Claude runtime is unavailable") from exc
        if not base or not base.available or base.source != "deployment":
            raise HTTPException(400, "Select an available deployment-owned base profile")
        if existing:
            raise HTTPException(409, "Profile IDs are immutable; choose a new ID")
        profile = RegisteredClaudeProfile(**body.model_dump(), created_by=subject)
        try:
            await resolved_repository.create_claude_profile(profile)
        except RevisionConflictError as exc:
            raise HTTPException(409, "Profile IDs are immutable; choose a new ID") from exc
        except PyMongoError as exc:
            raise HTTPException(503, "Profile could not be saved") from exc
        try:
            await refresh_operator_profiles()
        except Exception as exc:
            # Publication is committed; an optional read must not suppress its
            # success response and the BFF's corresponding audit event.
            logger.warning("Operator profile saved but catalog refresh failed (%s)", type(exc).__name__)
        return {"success": True, "data": profile}

    @app.post("/api/v1/admin/agentcore-connections", status_code=status.HTTP_201_CREATED)
    async def connect_agentcore(
        body: ConnectAgentCoreRequest,
        subject: str = Depends(caller_subject),
        x_harness_engine_admin: Annotated[str | None, Header()] = None,
    ) -> dict[str, object]:
        # The BFF supplies this marker only after both admin capability and
        # platform system_config authorization; public proxies never forward it.
        if x_harness_engine_admin != "true":
            raise HTTPException(status.HTTP_403_FORBIDDEN, "Platform administrator required")
        if body.profile_id in resolved_settings.agentcore_targets():
            raise HTTPException(status.HTTP_409_CONFLICT, "This profile ID is configured by the operator")
        profile = RegisteredAgentCoreProfile(profile_id=body.profile_id, target=body.target(), created_by=subject)
        try:
            await resolved_repository.create_agentcore_profile(profile)
        except RevisionConflictError as exc:
            existing = next((item for item in await resolved_repository.list_agentcore_profiles() if item.profile_id == body.profile_id), None)
            if existing is None or existing.target != profile.target:
                raise HTTPException(status.HTTP_409_CONFLICT, "This connection ID already points to another target; use another ID") from exc
        except PyMongoError as exc:
            logger.error("AgentCore connection %s could not be saved (%s)", body.profile_id, type(exc).__name__)
            raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "Connection could not be saved; retry with the same connection ID") from exc
        await refresh_operator_profiles()
        return {"success": True, "data": {"profile_id": profile.profile_id, "provisioning": "shared", "persistence": resolved_settings.storage_backend}}

    def ensure_owner(run: RunRecord | None, subject: str) -> RunRecord:
        if run is None or run.owner_subject != subject:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Run not found")
        return run

    def has_conversation_read_scope(request: Request, agent_id: str, conversation_id: str) -> bool:
        # The authenticated internal BFF sets this bounded read scope only after
        # checking the viewer's current conversation permission. Mutation routes
        # continue to use the real caller subject and never consume this scope.
        return (request.headers.get("x-harness-read-conversation") == conversation_id
                and request.headers.get("x-harness-read-agent") == agent_id)

    def ensure_reader(run: RunRecord | None, subject: str, request: Request) -> RunRecord:
        if run is not None:
            if request.headers.get("x-harness-read-conversation"):
                if has_conversation_read_scope(request, run.agent_id, run.conversation_id):
                    return run
            elif run.owner_subject == subject:
                return run
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Run not found")

    @app.get("/healthz")
    async def health() -> dict[str, object]:
        return {"status": "ok", "service": "harness-engine"}

    @app.get("/api/v1/harnesses")
    async def catalog(_: str = Depends(caller_subject)) -> dict[str, object]:
        return {
            "success": True,
            "data": {
                "contract_version": 2,
                "catalog_revision": registry.catalog_revision,
                "harnesses": registry.catalog(),
            },
        }

    @app.post("/api/v1/agent-drafts/validate")
    async def validate_agent_draft(
        body: ValidateAgentDraftRequest,
        _: str = Depends(caller_subject),
    ) -> dict[str, object]:
        try:
            validation = registry.validate(body.blueprint, body.catalog_revision)
        except HarnessNotFoundError as exc:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "Unknown harness") from exc
        return {"success": True, "data": validation}

    @app.get("/api/v1/agents/{agent_id}")
    async def get_agent(agent_id: str, version: int | None = None, _: str = Depends(caller_subject)) -> dict[str, object]:
        record = await resolved_repository.get_agent(agent_id)
        selected = await resolved_repository.get_agent_version(agent_id, version)
        if record is None or selected is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Harness agent not found")
        return {"success": True, "data": {"record": record, "version": selected}}

    @app.put("/api/v1/agents/{agent_id}")
    async def put_agent(
        agent_id: str,
        body: SaveAgentRequest,
        _: str = Depends(caller_subject),
    ) -> dict[str, object]:
        if body.blueprint.id != agent_id:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_ENTITY, "Agent path and blueprint IDs differ"
            )
        try:
            validation = registry.validate(body.blueprint, body.catalog_revision)
        except HarnessNotFoundError as exc:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "Unknown harness") from exc
        if not validation.valid:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_ENTITY,
                {"message": "Agent blueprint is invalid", "issues": validation.model_dump(mode="json")["issues"]},
            )
        if body.config_fingerprint and body.config_fingerprint != validation.config_fingerprint:
            raise HTTPException(
                status.HTTP_409_CONFLICT, "Agent draft changed after server validation"
            )
        current_record = await resolved_repository.get_agent(agent_id)
        if body.expected_revision is not None and (
            current_record is None
            or current_record.revision != body.expected_revision
        ):
            raise HTTPException(
                status.HTTP_409_CONFLICT, "Harness agent revision conflict"
            )
        current_resource = await resolved_repository.get_provider_resource(agent_id)
        prepared_resource = None
        resource_created = False
        if validation.normalized_blueprint.harness.id == "agentcore":
            try:
                prepared_resource, resource_created = (
                    await resolved_agentcore_provisioner.ensure(
                        validation.normalized_blueprint, current_resource
                    )
                )
            except ProviderProvisioningError as exc:
                raise HTTPException(
                    status.HTTP_502_BAD_GATEWAY, str(exc)
                ) from exc
            if prepared_resource is not None:
                await resolved_repository.save_provider_resource(prepared_resource)

        try:
            record, version = await resolved_repository.save_agent(
                validation.normalized_blueprint,
                validation.config_fingerprint,
                validation.catalog_revision,
                body.expected_revision,
            )
        except RevisionConflictError as exc:
            if prepared_resource is not None:
                if resource_created:
                    try:
                        await resolved_agentcore_provisioner.delete(prepared_resource)
                    except ProviderProvisioningError:
                        pass
                if current_resource is not None:
                    await resolved_repository.save_provider_resource(current_resource)
                else:
                    await resolved_repository.delete_provider_resource(agent_id)
            raise HTTPException(status.HTTP_409_CONFLICT, "Harness agent revision conflict") from exc

        if current_resource is not None and (
            prepared_resource is None
            or current_resource.arn != prepared_resource.arn
        ):
            try:
                await resolved_agentcore_provisioner.delete(current_resource)
            except ProviderProvisioningError:
                # The saved agent no longer references this resource. A later
                # reconciliation pass can retry cleanup without breaking save.
                pass
            if prepared_resource is None:
                await resolved_repository.delete_provider_resource(agent_id)
        return {"success": True, "data": {"record": record, "version": version}}

    @app.delete("/api/v1/agents/{agent_id}")
    async def delete_agent(
        agent_id: str, _: str = Depends(caller_subject)
    ) -> dict[str, object]:
        resource = await resolved_repository.get_provider_resource(agent_id)
        if resource is not None:
            try:
                await resolved_agentcore_provisioner.delete(resource)
            except ProviderProvisioningError as exc:
                raise HTTPException(
                    status.HTTP_502_BAD_GATEWAY, str(exc)
                ) from exc
            await resolved_repository.delete_provider_resource(agent_id)
        deleted = await resolved_repository.delete_agent(agent_id)
        return {"success": True, "data": {"deleted": deleted, "agent_id": agent_id}}

    async def refresh_native_version(
        agent_id: str,
        record: AgentRecord | None,
        version: AgentVersion | None,
    ) -> AgentVersion | None:
        """Adopt once, then follow deployment seeds only for new Deep Agents sessions."""
        deep = registry.adapter("dynamic_agents")
        try:
            blueprint = await deep.runtime.snapshot(agent_id, previous=version.blueprint if version else None)
        except ValueError as exc:
            raise HTTPException(409, "Native configuration is unavailable") from exc
        if blueprint is None:
            return version
        validation = registry.validate(blueprint)
        if not validation.valid:
            raise HTTPException(409, "Native configuration cannot be adopted")
        if version and version.config_fingerprint == validation.config_fingerprint:
            return version
        try:
            _, saved = await resolved_repository.save_agent(
                validation.normalized_blueprint,
                validation.config_fingerprint,
                validation.catalog_revision,
                record.revision if record else 0,
            )
        except RevisionConflictError as exc:
            # Multiple replicas may observe the same seed change on first use.
            winner = await resolved_repository.get_agent_version(agent_id)
            if winner and winner.config_fingerprint == validation.config_fingerprint:
                return winner
            raise HTTPException(409, "Harness agent revision conflict") from exc
        if version:
            old_tools = version.blueprint.harness.options["runtime"].get("allowed_tools")
            new_tools = saved.blueprint.harness.options["runtime"].get("allowed_tools")
            logger.info(
                "Refreshed config-driven agent %s from version %d to %d (tool selection changed: %s)",
                agent_id, version.version, saved.version, old_tools != new_tools,
            )
        return saved

    @app.post("/api/v1/runs", status_code=status.HTTP_202_ACCEPTED)
    async def start_run(
        request: Request,
        body: CreateRunRequest,
        subject: str = Depends(caller_subject),
    ) -> dict[str, object]:
        incoming_traceparent = request.headers.get("traceparent")
        traceparent = (
            incoming_traceparent.lower()
            if incoming_traceparent
            and re.fullmatch(
                r"00-[0-9a-fA-F]{32}-[0-9a-fA-F]{16}-0[01]", incoming_traceparent
            )
            else None
        )
        identity = None
        caller_token = request.headers.get("x-harness-caller-token")
        if caller_token:
            try:
                user_context = json.loads(base64.b64decode(request.headers.get("x-harness-caller-context", "e30="), validate=True))
                if not isinstance(user_context, dict):
                    raise ValueError("Invalid caller context")
                identity = ExecutionIdentity(
                    subject=subject, email=request.headers.get("x-harness-caller-email"),
                    principal_type="service_account" if request.headers.get("x-harness-caller-type") == "service_account" else "user",
                    bearer=caller_token, user_context=user_context,
                )
            except (ValueError, TypeError) as exc:
                raise HTTPException(400, "Invalid delegated caller context") from exc
        try:
            record = await resolved_repository.get_agent(body.agent_id)
            pinned = await session_manager.current(subject, body.agent_id, body.conversation_id)
            selected = pinned.agent_version if pinned and pinned.status == "active" else body.agent_version
            version = None
            if record is not None:
                version = await resolved_repository.get_agent_version(body.agent_id, selected or record.current_version)
            new_native_chat = (
                selected is None
                and body.command == "start"
                and (pinned is None or pinned.status == "closed")
                and record is not None and record.enabled
                and version is not None and version.blueprint.harness.id == "dynamic_agents"
            )
            if resolved_settings.deep_agents_enabled and (record is None or new_native_chat):
                if identity is None:
                    raise HTTPException(401, "Deep Agents requires delegated caller credentials")
                version = await refresh_native_version(body.agent_id, record, version)
            if version:
                descriptor = registry.adapter(version.blueprint.harness.id).descriptor
                for capability, required in (("human_input.resume", body.command == "resume"), ("thread.rewind", body.command == "rewind"), ("attachments", bool(body.attachments))):
                    support = descriptor.capabilities.get(capability)
                    if required and (support is None or support.level not in {"native", "emulated"}):
                        raise HTTPException(409, f"Harness does not support {capability}")
                if descriptor.id == "dynamic_agents" and identity is None:
                    raise HTTPException(401, "Deep Agents requires delegated caller credentials")
                if descriptor.id in {"claude_agent_sdk", "claude_agent_sdk_remote", "claude_code_acp", "claude_code_cli_acp"} and version.blueprint.tools.bindings and identity is None:
                    raise HTTPException(401, "Claude MCP tools require delegated caller credentials")
            run = await coordinator.start_run(body, subject, traceparent, identity)
        except AgentNotRunnableError as exc:
            raise HTTPException(
                status.HTTP_409_CONFLICT, "Agent has no runnable harness version"
            ) from exc
        except RunAdmissionError as exc:
            raise HTTPException(status.HTTP_409_CONFLICT, str(exc)) from exc
        return {"success": True, "data": run}

    @app.post("/api/v1/run-requests/lookup")
    async def lookup_run_request(body: LookupRunRequest, subject: str = Depends(caller_subject)) -> dict[str, object]:
        if not body.client_request_id:
            raise HTTPException(400, "client_request_id is required")
        run = await resolved_repository.find_run_request(subject, body.agent_id, body.conversation_id, body.client_request_id)
        return {"success": True, "data": run}

    @app.post("/api/v1/sessions/lookup")
    async def lookup_session(
        body: ClearAgentSessionRequest, request: Request, subject: str = Depends(caller_subject)
    ) -> dict[str, object]:
        if request.headers.get("x-harness-read-conversation") and not has_conversation_read_scope(request, body.agent_id, body.conversation_id):
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Session not found")
        if has_conversation_read_scope(request, body.agent_id, body.conversation_id):
            latest = await resolved_repository.get_latest_conversation_run(body.agent_id, body.conversation_id)
            binding = await resolved_repository.get_session(latest.binding_id) if latest else None
            return {"success": True, "data": {
                "harness_id": latest.harness_id if latest else None,
                "active_run": latest if latest and latest.status not in TERMINAL_RUN_STATUSES else None,
                "last_run": latest,
                "pending_interrupt": binding.pending_interrupt if binding else None,
            }}
        run = await resolved_repository.get_active_run(subject, body.agent_id, body.conversation_id)
        binding = await session_manager.current(subject, body.agent_id, body.conversation_id)
        harness_id = run.harness_id if run else (
            binding.harness_id if binding and binding.status == "active" else None
        )
        return {"success": True, "data": {
            "harness_id": harness_id,
            "binding_id": binding.binding_id if binding else None,
            "native_thread_id": binding.provider_session_id if binding else None,
            "agent_version": binding.agent_version if binding else None,
            "pending_interrupt": binding.pending_interrupt if binding else None,
            "status": binding.status if binding else None,
            "active_run": run,
            "last_run": await resolved_repository.get_run(binding.last_run_id) if binding and binding.last_run_id else None,
        }}

    @app.post("/api/v1/sessions/clear")
    async def clear_session(
        body: ClearAgentSessionRequest,
        subject: str = Depends(caller_subject),
    ) -> dict[str, object]:
        result = await coordinator.clear_session(
            subject, body.agent_id, body.conversation_id
        )
        return {"success": True, "data": result}

    @app.post("/api/v1/sessions/restart-runtime")
    async def restart_runtime(body: ClearAgentSessionRequest, subject: str = Depends(caller_subject)) -> dict[str, object]:
        binding = await session_manager.current(subject, body.agent_id, body.conversation_id)
        if not binding or binding.harness_id != "dynamic_agents":
            raise HTTPException(409, "This session does not support runtime reconnect")
        if binding.active_run:
            raise HTTPException(409, "Stop the active run before reconnecting tools")
        await registry.adapter(binding.harness_id).runtime.restart_session(binding)
        return {"success": True, "invalidated": True}

    @app.get("/api/v1/runs/{run_id}")
    async def get_run(run_id: str, request: Request, subject: str = Depends(caller_subject)) -> dict[str, object]:
        return {
            "success": True,
            "data": ensure_reader(await resolved_repository.get_run(run_id), subject, request),
        }

    @app.exception_handler(ReplayGapError)
    async def replay_gap_error(_: Request, exc: ReplayGapError) -> JSONResponse:
        return JSONResponse(
            {"success": False, "error": str(exc), "code": "replay_unavailable"}, status_code=409
        )

    @app.get("/api/v1/runs/{run_id}/events")
    async def get_events(
        run_id: str,
        request: Request,
        subject: str = Depends(caller_subject),
        after: int = Query(0, ge=0),
        wait: float = Query(0.0, ge=0.0, le=30.0),
    ) -> dict[str, object]:
        ensure_reader(await resolved_repository.get_run(run_id), subject, request)
        events = await (
            resolved_repository.wait_for_events(run_id, after, wait)
            if wait > 0
            else resolved_repository.list_events(run_id, after)
        )
        refreshed = ensure_reader(await resolved_repository.get_run(run_id), subject, request)
        page = EventPage(
            run=refreshed,
            events=events,
            next_cursor=events[-1].sequence if events else after,
        )
        return {"success": True, "data": page}

    @app.get("/api/v1/runs/{run_id}/events/stream")
    async def stream_events(
        request: Request,
        run_id: str,
        subject: str = Depends(caller_subject),
        after: int = Query(0, ge=0),
    ) -> StreamingResponse:
        ensure_reader(await resolved_repository.get_run(run_id), subject, request)

        await resolved_repository.list_events(run_id, after)

        async def generate() -> AsyncIterator[str]:
            cursor = after
            while True:
                if await request.is_disconnected():
                    return
                try:
                    events = await resolved_repository.wait_for_events(
                        run_id, cursor, resolved_settings.long_poll_seconds
                    )
                except ReplayGapError:
                    yield 'event: run.failed\ndata: {"code":"replay_unavailable","message":"Replay events are missing or expired"}\n\n'
                    return
                for event in events:
                    cursor = event.sequence
                    yield (
                        f"id: {event.sequence}\nevent: {event.event_type}\n"
                        f"data: {json.dumps(event.data)}\n\n"
                    )
                run = await resolved_repository.get_run(run_id)
                if run and run.status in TERMINAL_RUN_STATUSES and cursor >= run.last_sequence:
                    return
                if not events:
                    yield ": keepalive\n\n"

        return StreamingResponse(
            generate(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"},
        )

    @app.delete("/api/v1/runs/{run_id}")
    async def cancel_run(
        run_id: str, subject: str = Depends(caller_subject)
    ) -> dict[str, object]:
        ensure_owner(await resolved_repository.get_run(run_id), subject)
        return {"success": True, "data": await coordinator.cancel(run_id)}

    @app.post("/api/v1/runs/cancel-active")
    async def cancel_active_run(
        body: CancelActiveRunRequest,
        subject: str = Depends(caller_subject),
    ) -> dict[str, object]:
        result = await coordinator.cancel_active(
            subject, body.agent_id, body.conversation_id
        )
        return {"success": True, "data": result}

    return app


app = create_app()


if __name__ == "__main__":
    settings = Settings()
    uvicorn.run("harness_engine.main:app", host=settings.host, port=settings.port, reload=False)
