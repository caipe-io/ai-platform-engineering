"""Disconnect-independent run lifecycle and replay coordination."""

from __future__ import annotations

import asyncio
import hashlib
import logging
from contextlib import aclosing, suppress
from uuid import uuid4

from agent_telemetry import scope_session
from agent_telemetry.scope import ScopeRun

from harness_engine.adapters.base import ExecutionUnconfirmedError
from harness_engine.brokers import PromptCompiler
from harness_engine.models import (
    TERMINAL_RUN_STATUSES,
    AgentVersion,
    CancelActiveRunResult,
    ClearAgentSessionResult,
    CreateRunRequest,
    ExecutionIdentity,
    RenderedPrompt,
    RunContext,
    RunRecord,
    RunStatus,
    SessionBinding,
    TurnInput,
    TurnOutcome,
)
from harness_engine.registry import HarnessRegistry
from harness_engine.repository import RunAdmissionError, RunRepository
from harness_engine.resume import validate_resume_response
from harness_engine.sessions import (
    AgentSessionClosedError,
    AgentSessionNotRunnableError,
    CAIPEAgentSessionManager,
)

logger = logging.getLogger(__name__)


class AgentNotRunnableError(Exception):
    """The requested agent or pinned version cannot be executed."""


class RunCoordinator:
    """Own provider tasks independently from any browser/BFF response stream."""

    def __init__(
        self,
        repository: RunRepository,
        registry: HarnessRegistry,
        session_manager: CAIPEAgentSessionManager,
        prompt_compiler: PromptCompiler,
    ) -> None:
        self._repository = repository
        self._registry = registry
        self._session_manager = session_manager
        self._prompt_compiler = prompt_compiler
        self._tasks: dict[str, asyncio.Task[None]] = {}
        self._run_bindings: dict[str, str] = {}

    async def start_run(
        self,
        request: CreateRunRequest,
        owner_subject: str,
        traceparent: str | None = None,
        identity: ExecutionIdentity | None = None,
        *, parent_run_id: str | None = None,
    ) -> RunRecord:
        if parent_run_id:
            parent = await self._repository.get_run(parent_run_id)
            parent_version = await self._repository.get_agent_version(parent.agent_id, parent.agent_version) if parent else None
            if (parent is None or parent.owner_subject != owner_subject or parent.harness_id != "dynamic_agents"
                    or parent.parent_run_id or parent.status != RunStatus.RUNNING or parent.cancellation_requested
                    or parent_version is None or request.agent_id not in parent_version.blueprint.delegation.agents):
                raise RunAdmissionError("Child admission requires an active authorized parent and selected child")
        if request.client_request_id:
            existing = await self._repository.find_run_request(owner_subject, request.agent_id, request.conversation_id, request.client_request_id)
            if existing is not None:
                if existing.parent_run_id != parent_run_id:
                    raise RunAdmissionError("Request ID belongs to another delegation")
                if request.agent_version is not None and request.agent_version != existing.agent_version:
                    raise RunAdmissionError("Request ID was already used with a different agent version")
                fingerprint = hashlib.sha256(request.model_copy(update={"agent_version": existing.agent_version}).model_dump_json().encode()).hexdigest()
                if existing.request_fingerprint != fingerprint:
                    raise RunAdmissionError("Request ID was already used with different input")
                return existing
        try:
            binding, version = await self._session_manager.resolve(
                owner_subject, request.agent_id, request.conversation_id, request.agent_version
            )
        except AgentSessionNotRunnableError as exc:
            raise AgentNotRunnableError(request.agent_id) from exc

        if request.command == "resume" and binding.pending_interrupt and binding.pending_interrupt.get("run_id") == request.resumes_run_id:
            validate_resume_response(binding.pending_interrupt, request.resume_data or {})
        run = RunRecord(
            run_id=f"run-{uuid4().hex}",
            parent_run_id=parent_run_id,
            owner_subject=owner_subject,
            agent_id=request.agent_id,
            agent_version=version.version,
            conversation_id=request.conversation_id,
            binding_id=binding.binding_id,
            harness_id=binding.harness_id,
            profile_id=binding.profile_id,
            provider_session_id=binding.provider_session_id,
            client_request_id=request.client_request_id,
            turn_id=request.turn_id,
            request_fingerprint=hashlib.sha256(request.model_copy(update={"agent_version": version.version}).model_dump_json().encode()).hexdigest(),
            traceparent=traceparent,
            command=request.command,
            resumes_run_id=request.resumes_run_id,
            interrupt_id=request.interrupt_id,
        )
        run, admitted = await self._repository.admit_run(run)
        if not admitted:
            return run
        self._launch(run, request, version, binding, identity)
        return run

    def _launch(self, run: RunRecord, request: CreateRunRequest, version: AgentVersion,
                binding: SessionBinding, identity: ExecutionIdentity | None,
                prepared_prompt: RenderedPrompt | None = None, operator_model: str | None = None) -> None:
        task = asyncio.create_task(self._pump(run, request, version, binding, identity, prepared_prompt, operator_model),
                                   name=f"harness-run:{run.run_id}")
        self._tasks[run.run_id] = task
        self._run_bindings[run.run_id] = binding.binding_id

        def forget(_: asyncio.Task[None]) -> None:
            self._tasks.pop(run.run_id, None)
            self._run_bindings.pop(run.run_id, None)

        task.add_done_callback(forget)

    async def start_context(self, context: RunContext) -> RunRecord:
        """Admit a trusted worker request using the same producer fence and pump."""
        fingerprint = hashlib.sha256(context.model_dump_json(exclude={"operator_model"} if context.operator_model is None else set()).encode()).hexdigest()
        prior = await self._repository.get_run(context.turn.run_id)
        if prior is not None:
            if prior.owner_subject != context.binding.owner_subject or prior.request_fingerprint != fingerprint:
                raise RunAdmissionError("Worker run ID was already used with different input")
            return prior
        binding = await self._repository.create_session(context.binding.model_copy(update={
            "active_run": None, "last_run_id": None, "dispatch_started": False,
            "pending_interrupt": None, "resume_run_id": None,
        }))
        for field in ("owner_subject", "agent_id", "conversation_id", "agent_version", "harness_id", "profile_id", "provider_session_id", "epoch"):
            if getattr(binding, field) != getattr(context.binding, field):
                raise RunAdmissionError("Worker session does not match the admitted context")
        run = RunRecord(run_id=context.turn.run_id, owner_subject=binding.owner_subject,
            agent_id=binding.agent_id, agent_version=binding.agent_version, conversation_id=binding.conversation_id,
            binding_id=binding.binding_id, harness_id=binding.harness_id, profile_id=binding.profile_id,
            provider_session_id=binding.provider_session_id, client_request_id=context.turn.run_id,
            request_fingerprint=fingerprint, turn_id=context.turn.turn_id, traceparent=context.turn.traceparent)
        run, admitted = await self._repository.admit_run(run)
        if admitted:
            version = AgentVersion(agent_id=binding.agent_id, version=binding.agent_version,
                blueprint=context.blueprint, config_fingerprint=fingerprint, catalog_revision="worker-context")
            request = CreateRunRequest(agent_id=binding.agent_id, conversation_id=binding.conversation_id,
                                       **context.turn.model_dump(exclude={"run_id", "traceparent"}))
            self._launch(run, request, version, binding, context.identity, context.prompt, context.operator_model)
        return run

    async def _watch_cancellation(self, run: RunRecord, producer: asyncio.Task[None]) -> None:
        try:
            while not producer.done():
                current = await self._repository.get_run(run.run_id)
                binding = await self._repository.get_session(run.binding_id)
                if current is None or current.cancellation_requested or binding is None or binding.status != "active":
                    # Dispatched providers drain before their session can be reused.
                    adapter = self._registry.adapter(run.harness_id)
                    if binding and binding.dispatch_started and hasattr(adapter, "cancel_run"):
                        if not await adapter.cancel_run(run.run_id):
                            await asyncio.sleep(0.1)
                            continue
                    elif (binding is None or not binding.dispatch_started) and not producer.cancelling():
                        producer.cancel()
                    return
                await asyncio.sleep(0.1)
        except Exception:
            logger.exception("Harness cancellation monitor failed", extra={"run_id": run.run_id})

    async def _pump(
        self, run: RunRecord, request: CreateRunRequest, version: AgentVersion, binding: SessionBinding,
        identity: ExecutionIdentity | None = None,
        prepared_prompt: RenderedPrompt | None = None,
        operator_model: str | None = None,
    ) -> None:
        with scope_session(run.agent_id, run.conversation_id, run.run_id, run.traceparent,
                           canonical_tools=run.harness_id != "dynamic_agents") as telemetry:
            await self._pump_impl(
                run, request, version, binding, identity, prepared_prompt, operator_model, telemetry
            )

    async def _pump_impl(
        self, run: RunRecord, request: CreateRunRequest, version: AgentVersion, binding: SessionBinding,
        identity: ExecutionIdentity | None = None,
        prepared_prompt: RenderedPrompt | None = None,
        operator_model: str | None = None,
        telemetry: ScopeRun | None = None,
    ) -> None:
        producer = asyncio.current_task()
        assert producer is not None
        watcher = asyncio.create_task(self._watch_cancellation(run, producer))
        release_reservation = True
        try:
            await self._session_manager.ensure_active(binding)
            rendered_prompt = prepared_prompt or await self._prompt_compiler.compile(version.blueprint)
            if request.context:
                rendered_prompt = rendered_prompt.model_copy(
                    update={
                        "system": (
                            f"{rendered_prompt.system}\n\n"
                            f"<client-system-context>\n{request.context}\n"
                            "</client-system-context>"
                        )
                    }
                )
            context = RunContext(
                operator_model=operator_model,
                blueprint=version.blueprint,
                binding=binding,
                prompt=rendered_prompt,
                turn=TurnInput(**request.model_dump(exclude={"agent_id", "agent_version", "conversation_id", "context", "client_request_id", "resumes_run_id", "interrupt_id"}), run_id=run.run_id, traceparent=run.traceparent),
                identity=identity,
            )

            await self._session_manager.ensure_active(binding)
            await self._repository.append_event(
                run.run_id,
                "run.started",
                {
                    "harness_id": run.harness_id,
                    "agent_version": run.agent_version,
                    "binding_id": run.binding_id,
                },
                RunStatus.RUNNING,
            )
            if not await self._repository.claim_dispatch(run.binding_id, run.run_id):
                raise AgentSessionClosedError(run.binding_id)
            current = await self._repository.get_run(run.run_id)
            if current is None or current.cancellation_requested:
                raise asyncio.CancelledError
            adapter = self._registry.adapter(run.harness_id)
            outcome: TurnOutcome | None = None
            v2 = adapter.descriptor.contract_version == 2
            execution = adapter.execute(context) if v2 else adapter.stream(context)
            async with aclosing(execution) as events:
                async for event in events:
                    if isinstance(event, TurnOutcome):
                        if outcome is not None:
                            raise RuntimeError("Adapter emitted duplicate outcomes")
                        outcome = event
                        continue
                    if outcome is not None:
                        raise RuntimeError("Adapter emitted events after its outcome")
                    current = await self._repository.get_run(run.run_id)
                    updated_binding = await self._session_manager.observe_provider_event(
                        context.binding, event
                    )
                    if updated_binding.provider_session_id != context.binding.provider_session_id:
                        context = context.model_copy(update={"binding": updated_binding})
                        if updated_binding.provider_session_id:
                            await self._repository.update_run_provider_id(
                                run.run_id, updated_binding.provider_session_id
                            )
                    if telemetry is not None:
                        telemetry.event(event.event_type, event.data)
                    if current is not None and not current.cancellation_requested:
                        await self._repository.append_event(
                            run.run_id, event.event_type, event.data
                        )
            current = await self._repository.get_run(run.run_id)
            # A rewind can commit its fork while Stop is being requested. Its
            # returned checkpoint must remain visible as a completed operation.
            committed_rewind = (
                request.command == "rewind" and outcome is not None and outcome.status == "completed"
                and bool(outcome.result and outcome.result.get("checkpoint_id"))
            )
            if current is None or current.cancellation_requested and not committed_rewind:
                raise asyncio.CancelledError
            await self._session_manager.ensure_active(context.binding)
            if v2 and outcome is None:
                raise RuntimeError("Adapter did not report an execution outcome")
            if outcome and outcome.status == "cancelled":
                raise asyncio.CancelledError
            if outcome and outcome.result:
                await self._repository.append_event(run.run_id, "result.updated", outcome.result)
            if telemetry is not None and outcome is not None:
                telemetry.status = outcome.status
            if outcome and outcome.status == "paused":
                if not outcome.interrupt or not outcome.interrupt.get("interrupt_id"):
                    raise RuntimeError("Paused execution requires a persisted interrupt")
                pending = {**outcome.interrupt, "run_id": run.run_id}
                await self._repository.set_session_interrupt(run.binding_id, run.run_id, pending)
                await self._repository.append_event(run.run_id, "run.paused", pending, RunStatus.PAUSED)
            else:
                await self._repository.set_session_interrupt(run.binding_id, run.run_id, None)
                await self._repository.append_event(run.run_id, "run.completed", {}, RunStatus.COMPLETED)
        except ExecutionUnconfirmedError:
            if telemetry is not None:
                telemetry.status = "unconfirmed"
            release_reservation = False
            logger.error("Remote execution could not be confirmed", extra={"run_id": run.run_id})
            await self._repository.append_event(run.run_id, "run.failed", {
                "code": "execution_unconfirmed", "message": "The remote worker may still be running; its session remains reserved",
            }, RunStatus.FAILED)
        except asyncio.CancelledError:
            if telemetry is not None:
                telemetry.status = "cancelled"
            await self._repository.append_event(
                run.run_id, "run.cancelled", {}, RunStatus.CANCELLED
            )
            raise
        except AgentSessionClosedError:
            if telemetry is not None:
                telemetry.status = "cancelled"
            await self._repository.append_event(
                run.run_id, "run.cancelled", {}, RunStatus.CANCELLED
            )
        except Exception:
            if telemetry is not None:
                telemetry.status = "failed"
            logger.exception("Harness run failed", extra={"run_id": run.run_id})
            await self._repository.append_event(
                run.run_id,
                "run.failed",
                {
                    "code": "provider_error",
                    "message": "Harness execution failed; inspect the correlated server trace",
                },
                RunStatus.FAILED,
            )

        finally:
            watcher.cancel()
            with suppress(asyncio.CancelledError):
                await watcher
            if release_reservation:
                await self._repository.release_run(run.binding_id, run.run_id)

    async def cancel(self, run_id: str) -> RunRecord | None:
        run = await self._repository.request_cancellation(run_id)
        if run is None:
            return run
        task = self._tasks.get(run_id)
        # Terminal status is persisted before the producer releases its session.
        if run.status in TERMINAL_RUN_STATUSES and task is None:
            return run
        if task:
            binding = await self._repository.get_session(run.binding_id)
            if run.status not in TERMINAL_RUN_STATUSES and not task.done() and not task.cancelling() and (binding is None or not binding.dispatch_started):
                task.cancel()
            try:
                try:
                    await asyncio.wait_for(asyncio.shield(task), timeout=0.5)
                except TimeoutError:
                    run = await self._repository.get_run(run_id)
                    if run is None or run.status not in TERMINAL_RUN_STATUSES:
                        return run
                    await asyncio.shield(task)
            except asyncio.CancelledError:
                if not task.done():
                    raise
            run = await self._repository.get_run(run_id)
            # A locally owned task cancelled before entering _pump has no finally block.
            if run and run.status not in TERMINAL_RUN_STATUSES:
                await self._repository.append_event(run_id, "run.cancelled", {}, RunStatus.CANCELLED)
                await self._repository.release_run(run.binding_id, run.run_id)
        else:
            # Only the owning producer can confirm stop and release its reservation.
            for _ in range(20):
                run = await self._repository.get_run(run_id)
                if run is None:
                    return None
                if run.status in TERMINAL_RUN_STATUSES:
                    binding = await self._repository.get_session(run.binding_id)
                    if binding is None or binding.active_run is None or binding.active_run.run_id != run_id:
                        return run
                await asyncio.sleep(0.025)
        return await self._repository.get_run(run_id)

    async def cancel_active(
        self, owner_subject: str, agent_id: str, conversation_id: str
    ) -> CancelActiveRunResult:
        run = await self._repository.get_active_run(
            owner_subject, agent_id, conversation_id
        )
        if run is None:
            return CancelActiveRunResult(cancelled=False)
        cancelled = await self.cancel(run.run_id)
        binding = await self._repository.get_session(run.binding_id)
        released = binding is None or binding.active_run is None or binding.active_run.run_id != run.run_id
        return CancelActiveRunResult(
            cancelled=released and cancelled is not None and cancelled.status == RunStatus.CANCELLED,
            run_id=run.run_id,
            cancellation_requested=cancelled is not None and cancelled.cancellation_requested,
        )

    async def clear_session(
        self, owner_subject: str, agent_id: str, conversation_id: str
    ) -> ClearAgentSessionResult:
        binding = await self._session_manager.current(
            owner_subject, agent_id, conversation_id
        )
        result = await self._session_manager.clear(owner_subject, agent_id, conversation_id)
        if binding is not None:
            run_ids = {
                run_id for run_id, binding_id in self._run_bindings.items()
                if binding_id == binding.binding_id
            }
            if binding.active_run:
                run_ids.add(binding.active_run.run_id)
            for run_id in run_ids:
                await self.cancel(run_id)
        return result

    async def shutdown(self) -> None:
        tasks = list(self._tasks.values())
        for task in tasks:
            if not task.cancelling():
                task.cancel()
        for task in tasks:
            with suppress(asyncio.CancelledError):
                await task
