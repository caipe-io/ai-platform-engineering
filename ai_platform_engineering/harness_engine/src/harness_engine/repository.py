"""Agent, session, run, and canonical event persistence."""

from __future__ import annotations

import asyncio
import time
from collections import defaultdict
from collections.abc import Callable
from typing import Protocol

from pymongo import ASCENDING, DESCENDING, MongoClient, ReturnDocument
from pymongo.errors import DuplicateKeyError, OperationFailure

from harness_engine.models import (
    TERMINAL_RUN_STATUSES,
    AgentBlueprint,
    AgentRecord,
    AgentVersion,
    ProviderResource,
    RegisteredAgentCoreProfile,
    RegisteredClaudeProfile,
    RunEvent,
    RunRecord,
    RunStatus,
    SessionBinding,
    utc_now,
)


def _retry_replay_write[T](write: Callable[[], T]) -> T:
    """Retry aborted DocumentDB writes without advancing the durable event head."""
    for attempt in range(8):
        try:
            return write()
        except OperationFailure as exc:
            # A producer and replay readers can materialize the same pending
            # event concurrently. Code 112 means this write was aborted.
            if exc.code != 112 or attempt == 7:
                raise
            time.sleep(min(0.02 * 2**attempt, 0.25))
    raise AssertionError("Replay write retry exhausted")


class RevisionConflictError(Exception):
    """An optimistic agent update or unique insert failed."""


class RunAdmissionError(Exception):
    """The binding is closed, busy, or the request key was reused with new input."""


class ReplayGapError(Exception):
    """The durable replay tail is missing or has expired."""


def validate_replay(run: RunRecord, after: int, events: list[RunEvent]) -> None:
    expected = after + 1
    for event in events:
        if event.sequence != expected:
            raise ReplayGapError("Replay events are missing or expired")
        expected += 1
    if run.status in TERMINAL_RUN_STATUSES and expected <= run.last_sequence:
        raise ReplayGapError("The terminal replay tail is missing or expired")


class RunRepository(Protocol):
    async def initialize(self) -> None:
        raise NotImplementedError

    async def close(self) -> None:
        raise NotImplementedError

    async def list_claude_profiles(self) -> list[RegisteredClaudeProfile]:
        raise NotImplementedError

    async def create_claude_profile(self, profile: RegisteredClaudeProfile) -> None:
        raise NotImplementedError

    async def list_agentcore_profiles(self) -> list[RegisteredAgentCoreProfile]:
        raise NotImplementedError

    async def create_agentcore_profile(self, profile: RegisteredAgentCoreProfile) -> None:
        raise NotImplementedError

    async def get_agent(self, agent_id: str) -> AgentRecord | None:
        raise NotImplementedError

    async def get_agent_version(
        self, agent_id: str, version: int | None = None
    ) -> AgentVersion | None:
        raise NotImplementedError

    async def save_agent(
        self,
        blueprint: AgentBlueprint,
        config_fingerprint: str,
        catalog_revision: str,
        expected_revision: int | None,
    ) -> tuple[AgentRecord, AgentVersion]:
        """A zero revision requires a new record. None permits an unconditional save."""
        raise NotImplementedError

    async def delete_agent(self, agent_id: str) -> bool:
        raise NotImplementedError

    async def get_provider_resource(self, agent_id: str) -> ProviderResource | None:
        raise NotImplementedError

    async def save_provider_resource(self, resource: ProviderResource) -> ProviderResource:
        raise NotImplementedError

    async def delete_provider_resource(self, agent_id: str) -> bool:
        raise NotImplementedError

    async def get_session(self, binding_id: str) -> SessionBinding | None:
        raise NotImplementedError

    async def get_latest_session(
        self, owner_subject: str, agent_id: str, conversation_id: str
    ) -> SessionBinding | None:
        raise NotImplementedError

    async def create_session(self, binding: SessionBinding) -> SessionBinding:
        raise NotImplementedError

    async def update_session_provider_id(
        self, binding_id: str, provider_session_id: str
    ) -> SessionBinding:
        raise NotImplementedError

    async def close_session(self, binding_id: str) -> SessionBinding:
        raise NotImplementedError

    async def set_session_interrupt(self, binding_id: str, run_id: str, interrupt: dict[str, object] | None) -> None:
        raise NotImplementedError

    async def admit_run(self, run: RunRecord) -> tuple[RunRecord, bool]:
        raise NotImplementedError

    async def claim_dispatch(self, binding_id: str, run_id: str) -> bool:
        raise NotImplementedError

    async def release_run(self, binding_id: str, run_id: str) -> None:
        raise NotImplementedError

    async def create_run(self, run: RunRecord) -> RunRecord:
        raise NotImplementedError

    async def find_run_request(self, owner: str, agent_id: str, conversation_id: str, request_id: str) -> RunRecord | None:
        raise NotImplementedError

    async def get_run(self, run_id: str) -> RunRecord | None:
        raise NotImplementedError

    async def get_latest_conversation_run(self, agent_id: str, conversation_id: str) -> RunRecord | None:
        raise NotImplementedError

    async def request_cancellation(self, run_id: str) -> RunRecord | None:
        raise NotImplementedError

    async def get_active_run(
        self, owner_subject: str, agent_id: str, conversation_id: str
    ) -> RunRecord | None:
        raise NotImplementedError

    async def update_run_provider_id(self, run_id: str, provider_session_id: str) -> None:
        raise NotImplementedError

    async def append_event(
        self, run_id: str, event_type: str, data: dict[str, object], status: RunStatus | None = None
    ) -> RunEvent:
        raise NotImplementedError

    async def list_events(self, run_id: str, after: int) -> list[RunEvent]:
        raise NotImplementedError

    async def wait_for_events(self, run_id: str, after: int, timeout: float) -> list[RunEvent]:
        raise NotImplementedError


class InMemoryRunRepository:
    """Deterministic repository for local development and tests."""

    def __init__(self) -> None:
        self._agents: dict[str, AgentRecord] = {}
        self._versions: dict[tuple[str, int], AgentVersion] = {}
        self._sessions: dict[str, SessionBinding] = {}
        self._provider_resources: dict[str, ProviderResource] = {}
        self._agentcore_profiles: dict[str, RegisteredAgentCoreProfile] = {}
        self._claude_profiles: dict[str, RegisteredClaudeProfile] = {}
        self._runs: dict[str, RunRecord] = {}
        self._events: dict[str, list[RunEvent]] = defaultdict(list)
        self._conditions: dict[str, asyncio.Condition] = defaultdict(asyncio.Condition)
        self._lock = asyncio.Lock()

    async def initialize(self) -> None:
        return None

    async def close(self) -> None:
        return None

    async def list_claude_profiles(self) -> list[RegisteredClaudeProfile]:
        return [profile.model_copy(deep=True) for profile in self._claude_profiles.values()]

    async def create_claude_profile(self, profile: RegisteredClaudeProfile) -> None:
        async with self._lock:
            if profile.profile_id in self._claude_profiles:
                raise RevisionConflictError(profile.profile_id)
            self._claude_profiles[profile.profile_id] = profile.model_copy(deep=True)

    async def list_agentcore_profiles(self) -> list[RegisteredAgentCoreProfile]:
        return [profile.model_copy(deep=True) for profile in self._agentcore_profiles.values()]

    async def create_agentcore_profile(self, profile: RegisteredAgentCoreProfile) -> None:
        async with self._lock:
            if profile.profile_id in self._agentcore_profiles:
                raise RevisionConflictError(profile.profile_id)
            self._agentcore_profiles[profile.profile_id] = profile.model_copy(deep=True)

    async def get_agent(self, agent_id: str) -> AgentRecord | None:
        record = self._agents.get(agent_id)
        return record.model_copy(deep=True) if record else None

    async def get_agent_version(
        self, agent_id: str, version: int | None = None
    ) -> AgentVersion | None:
        if version is None:
            record = self._agents.get(agent_id)
            version = record.current_version if record else None
        stored = self._versions.get((agent_id, version)) if version else None
        return stored.model_copy(deep=True) if stored else None

    async def save_agent(
        self,
        blueprint: AgentBlueprint,
        config_fingerprint: str,
        catalog_revision: str,
        expected_revision: int | None,
    ) -> tuple[AgentRecord, AgentVersion]:
        async with self._lock:
            current = self._agents.get(blueprint.id)
            if expected_revision is not None and (current.revision if current else 0) != expected_revision:
                raise RevisionConflictError(blueprint.id)
            now = utc_now()
            version_number = current.current_version + 1 if current else 1
            version = AgentVersion(
                agent_id=blueprint.id,
                version=version_number,
                blueprint=blueprint,
                config_fingerprint=config_fingerprint,
                catalog_revision=catalog_revision,
                created_at=now,
            )
            record = AgentRecord(
                agent_id=blueprint.id,
                current_version=version_number,
                revision=(current.revision + 1) if current else 1,
                enabled=current.enabled if current else True,
                created_at=current.created_at if current else now,
                updated_at=now,
            )
            self._versions[(record.agent_id, version_number)] = version
            self._agents[record.agent_id] = record
            return record.model_copy(deep=True), version.model_copy(deep=True)

    async def delete_agent(self, agent_id: str) -> bool:
        async with self._lock:
            existed = self._agents.pop(agent_id, None) is not None
            for key in [key for key in self._versions if key[0] == agent_id]:
                del self._versions[key]
            for key in [
                key for key, session in self._sessions.items() if session.agent_id == agent_id
            ]:
                del self._sessions[key]
            return existed

    async def get_provider_resource(self, agent_id: str) -> ProviderResource | None:
        resource = self._provider_resources.get(agent_id)
        return resource.model_copy(deep=True) if resource else None

    async def save_provider_resource(self, resource: ProviderResource) -> ProviderResource:
        async with self._lock:
            self._provider_resources[resource.agent_id] = resource
            return resource.model_copy(deep=True)

    async def delete_provider_resource(self, agent_id: str) -> bool:
        async with self._lock:
            return self._provider_resources.pop(agent_id, None) is not None

    async def get_session(self, binding_id: str) -> SessionBinding | None:
        session = self._sessions.get(binding_id)
        return session.model_copy(deep=True) if session else None

    async def get_latest_session(
        self, owner_subject: str, agent_id: str, conversation_id: str
    ) -> SessionBinding | None:
        matches = [
            session
            for session in self._sessions.values()
            if session.owner_subject == owner_subject
            and session.agent_id == agent_id
            and session.conversation_id == conversation_id
        ]
        latest = max(matches, key=lambda session: session.epoch) if matches else None
        return latest.model_copy(deep=True) if latest else None

    async def create_session(self, binding: SessionBinding) -> SessionBinding:
        async with self._lock:
            current = self._sessions.get(binding.binding_id)
            if current:
                return current.model_copy(deep=True)
            self._sessions[binding.binding_id] = binding
            return binding.model_copy(deep=True)

    async def update_session_provider_id(
        self, binding_id: str, provider_session_id: str
    ) -> SessionBinding:
        async with self._lock:
            session = self._sessions[binding_id]
            if session.status != "active":
                raise RevisionConflictError(binding_id)
            stored = session.model_copy(
                update={
                    "provider_session_id": provider_session_id,
                    "revision": session.revision + 1,
                    "updated_at": utc_now(),
                }
            )
            self._sessions[binding_id] = stored
            return stored.model_copy(deep=True)

    async def close_session(self, binding_id: str) -> SessionBinding:
        async with self._lock:
            session = self._sessions[binding_id]
            if session.status == "closed":
                return session.model_copy(deep=True)
            stored = session.model_copy(
                update={
                    "status": "closed",
                    "revision": session.revision + 1,
                    "updated_at": utc_now(),
                }
            )
            self._sessions[binding_id] = stored
            return stored.model_copy(deep=True)

    async def set_session_interrupt(self, binding_id: str, run_id: str, interrupt: dict[str, object] | None) -> None:
        async with self._lock:
            binding = self._sessions[binding_id]
            if binding.status != "active" or not binding.active_run or binding.active_run.run_id != run_id:
                raise RevisionConflictError(binding_id)
            self._sessions[binding_id] = binding.model_copy(update={"pending_interrupt": interrupt, "resume_run_id": None})

    async def admit_run(self, run: RunRecord) -> tuple[RunRecord, bool]:
        async with self._lock:
            if run.client_request_id:
                for existing in self._runs.values():
                    if (existing.owner_subject, existing.agent_id, existing.conversation_id, existing.client_request_id) == (
                        run.owner_subject, run.agent_id, run.conversation_id, run.client_request_id
                    ):
                        if existing.request_fingerprint != run.request_fingerprint:
                            raise RunAdmissionError("Request ID was already used with different input")
                        return existing.model_copy(deep=True), False
            binding = self._sessions[run.binding_id]
            if binding.status != "active" or binding.active_run is not None:
                raise RunAdmissionError("Session is closed or already has an active run")
            if binding.native_state_key and any(
                other.binding_id != binding.binding_id and other.native_state_key == binding.native_state_key and other.active_run is not None
                for other in self._sessions.values()
            ):
                raise RunAdmissionError("Native thread already has an active producer")
            pending = binding.pending_interrupt
            if run.resumes_run_id:
                if not pending or pending.get("run_id") != run.resumes_run_id or pending.get("interrupt_id") != run.interrupt_id:
                    raise RunAdmissionError("Resume does not match the pending interrupt")
            elif pending and run.command not in {"rewind", "reconcile"}:
                raise RunAdmissionError("Session is paused; resume its pending interrupt or clear it")
            self._sessions[run.binding_id] = binding.model_copy(update={
                "active_run": run, "last_run_id": run.run_id, "dispatch_started": False,
                "resume_run_id": run.run_id if run.resumes_run_id else None,
            })
            self._runs[run.run_id] = run
            return run.model_copy(deep=True), True

    async def claim_dispatch(self, binding_id: str, run_id: str) -> bool:
        async with self._lock:
            binding = self._sessions[binding_id]
            active = binding.active_run
            if binding.status != "active" or active is None or active.run_id != run_id or binding.dispatch_started:
                return False
            self._sessions[binding_id] = binding.model_copy(
                update={"dispatch_started": True}
            )
            return True

    async def release_run(self, binding_id: str, run_id: str) -> None:
        async with self._lock:
            binding = self._sessions.get(binding_id)
            if binding and binding.active_run and binding.active_run.run_id == run_id:
                run = self._runs.get(run_id)
                ambiguous_resume = binding.status == "active" and binding.resume_run_id == run_id and binding.dispatch_started and run and run.status != RunStatus.PAUSED
                self._sessions[binding_id] = binding.model_copy(update={
                    "active_run": None, "dispatch_started": False, "resume_run_id": None,
                    "status": "degraded" if ambiguous_resume else binding.status,
                })

    async def create_run(self, run: RunRecord) -> RunRecord:
        async with self._lock:
            if run.run_id in self._runs:
                raise RevisionConflictError(run.run_id)
            self._runs[run.run_id] = run
            return run.model_copy(deep=True)

    async def find_run_request(self, owner: str, agent_id: str, conversation_id: str, request_id: str) -> RunRecord | None:
        return next((run.model_copy(deep=True) for run in self._runs.values() if
                     (run.owner_subject, run.agent_id, run.conversation_id, run.client_request_id) == (owner, agent_id, conversation_id, request_id)), None)

    async def get_run(self, run_id: str) -> RunRecord | None:
        run = self._runs.get(run_id)
        return run.model_copy(deep=True) if run else None

    async def get_latest_conversation_run(self, agent_id: str, conversation_id: str) -> RunRecord | None:
        matches = [run for run in self._runs.values()
                   if run.agent_id == agent_id and run.conversation_id == conversation_id]
        latest = max(matches, key=lambda run: run.created_at) if matches else None
        return latest.model_copy(deep=True) if latest else None

    async def request_cancellation(self, run_id: str) -> RunRecord | None:
        async with self._lock:
            run = self._runs.get(run_id)
            if run and run.status not in TERMINAL_RUN_STATUSES:
                run = run.model_copy(update={"cancellation_requested": True, "updated_at": utc_now()})
                self._runs[run_id] = run
            return run.model_copy(deep=True) if run else None

    async def get_active_run(
        self, owner_subject: str, agent_id: str, conversation_id: str
    ) -> RunRecord | None:
        matches = [
            run
            for run in self._runs.values()
            if run.owner_subject == owner_subject
            and run.agent_id == agent_id
            and run.conversation_id == conversation_id
            and run.status not in TERMINAL_RUN_STATUSES
        ]
        latest = max(matches, key=lambda run: run.created_at) if matches else None
        return latest.model_copy(deep=True) if latest else None

    async def update_run_provider_id(self, run_id: str, provider_session_id: str) -> None:
        async with self._lock:
            run = self._runs[run_id]
            self._runs[run_id] = run.model_copy(
                update={"provider_session_id": provider_session_id, "updated_at": utc_now()}
            )

    async def append_event(
        self, run_id: str, event_type: str, data: dict[str, object], status: RunStatus | None = None
    ) -> RunEvent:
        async with self._lock:
            run = self._runs[run_id]
            if run.status in TERMINAL_RUN_STATUSES:
                validate_replay(run, 0, self._events[run_id])
                return self._events[run_id][-1].model_copy(deep=True)
            sequence = run.last_sequence + 1
            event = RunEvent(run_id=run_id, sequence=sequence, event_type=event_type, data=data)
            run = run.model_copy(
                update={"last_sequence": sequence, "status": status or run.status, "updated_at": utc_now()}
            )
            self._runs[run_id] = run
            self._events[run_id].append(event)
        async with self._conditions[run_id]:
            self._conditions[run_id].notify_all()
        return event

    async def list_events(self, run_id: str, after: int) -> list[RunEvent]:
        events = [event.model_copy(deep=True) for event in self._events[run_id] if event.sequence > after]
        validate_replay(self._runs[run_id], after, events)
        return events

    async def wait_for_events(self, run_id: str, after: int, timeout: float) -> list[RunEvent]:
        events = await self.list_events(run_id, after)
        if events:
            return events
        async with self._conditions[run_id]:
            try:
                await asyncio.wait_for(self._conditions[run_id].wait(), timeout=timeout)
            except TimeoutError:
                pass
        return await self.list_events(run_id, after)


class MongoRunRepository:
    """Mongo-backed repository supporting replay and cross-replica sessions."""

    def __init__(self, uri: str, database: str, retention_seconds: int) -> None:
        self._client = MongoClient(uri, tz_aware=True)
        self._db = self._client[database]
        self._retention_seconds = retention_seconds

    async def initialize(self) -> None:
        def ensure_indexes() -> None:
            self._db.harness_agents.create_index("agent_id", unique=True)
            self._db.harness_agent_versions.create_index(
                [("agent_id", ASCENDING), ("version", ASCENDING)], unique=True
            )
            self._db.harness_provider_resources.create_index("agent_id", unique=True)
            self._db.harness_agentcore_profiles.create_index("profile_id", unique=True)
            self._db.harness_claude_profiles.create_index("profile_id", unique=True)
            self._db.harness_sessions.create_index("binding_id", unique=True)
            self._db.harness_sessions.create_index(
                "native_state_key", unique=True, name="exclusive_native_producer",
                partialFilterExpression={"native_state_key": {"$type": "string"}, "active_run.run_id": {"$type": "string"}},
            )
            self._db.harness_sessions.create_index(
                [
                    ("owner_subject", ASCENDING),
                    ("agent_id", ASCENDING),
                    ("conversation_id", ASCENDING),
                    ("epoch", ASCENDING),
                ],
                unique=True,
            )
            self._db.harness_runs.create_index("run_id", unique=True)
            self._db.harness_runs.create_index([("agent_id", ASCENDING), ("conversation_id", ASCENDING), ("created_at", DESCENDING)])
            self._db.harness_sessions.create_index([("agent_id", ASCENDING), ("conversation_id", ASCENDING), ("active_run.created_at", DESCENDING)])
            self._db.harness_runs.create_index(
                [("owner_subject", ASCENDING), ("agent_id", ASCENDING), ("conversation_id", ASCENDING), ("client_request_id", ASCENDING)],
                unique=True,
                partialFilterExpression={"client_request_id": {"$type": "string"}, "request_fingerprint": {"$type": "string"}},
            )
            self._db.harness_runs.create_index([("owner_subject", ASCENDING), ("created_at", ASCENDING)])
            self._db.harness_events.create_index([("run_id", ASCENDING), ("sequence", ASCENDING)], unique=True)
            self._db.harness_events.create_index("created_at", expireAfterSeconds=self._retention_seconds)

        await asyncio.to_thread(ensure_indexes)

    async def close(self) -> None:
        await asyncio.to_thread(self._client.close)

    async def list_claude_profiles(self) -> list[RegisteredClaudeProfile]:
        docs = await asyncio.to_thread(lambda: list(self._db.harness_claude_profiles.find({}, {"_id": 0})))
        return [RegisteredClaudeProfile.model_validate(doc) for doc in docs]

    async def create_claude_profile(self, profile: RegisteredClaudeProfile) -> None:
        try:
            await asyncio.to_thread(self._db.harness_claude_profiles.insert_one, profile.model_dump(mode="python"))
        except DuplicateKeyError as exc:
            raise RevisionConflictError(profile.profile_id) from exc

    async def list_agentcore_profiles(self) -> list[RegisteredAgentCoreProfile]:
        docs = await asyncio.to_thread(lambda: list(self._db.harness_agentcore_profiles.find({}, {"_id": 0})))
        return [RegisteredAgentCoreProfile.model_validate(doc) for doc in docs]

    async def create_agentcore_profile(self, profile: RegisteredAgentCoreProfile) -> None:
        try:
            await asyncio.to_thread(self._db.harness_agentcore_profiles.insert_one, profile.model_dump(mode="python"))
        except DuplicateKeyError as exc:
            raise RevisionConflictError(profile.profile_id) from exc

    async def get_agent(self, agent_id: str) -> AgentRecord | None:
        doc = await asyncio.to_thread(self._db.harness_agents.find_one, {"agent_id": agent_id}, {"_id": 0})
        return AgentRecord.model_validate(doc) if doc else None

    async def get_agent_version(
        self, agent_id: str, version: int | None = None
    ) -> AgentVersion | None:
        if version is None:
            record = await self.get_agent(agent_id)
            version = record.current_version if record else None
        if version is None:
            return None
        doc = await asyncio.to_thread(
            self._db.harness_agent_versions.find_one,
            {"agent_id": agent_id, "version": version},
            {"_id": 0},
        )
        return AgentVersion.model_validate(doc) if doc else None

    async def delete_agent(self, agent_id: str) -> bool:
        def delete() -> bool:
            result = self._db.harness_agents.delete_one({"agent_id": agent_id})
            self._db.harness_agent_versions.delete_many({"agent_id": agent_id})
            self._db.harness_sessions.delete_many({"agent_id": agent_id})
            return result.deleted_count > 0

        return await asyncio.to_thread(delete)

    async def get_provider_resource(self, agent_id: str) -> ProviderResource | None:
        doc = await asyncio.to_thread(
            self._db.harness_provider_resources.find_one,
            {"agent_id": agent_id},
            {"_id": 0},
        )
        return ProviderResource.model_validate(doc) if doc else None

    async def save_provider_resource(self, resource: ProviderResource) -> ProviderResource:
        await asyncio.to_thread(
            self._db.harness_provider_resources.replace_one,
            {"agent_id": resource.agent_id},
            resource.model_dump(mode="python"),
            upsert=True,
        )
        return resource

    async def delete_provider_resource(self, agent_id: str) -> bool:
        result = await asyncio.to_thread(
            self._db.harness_provider_resources.delete_one, {"agent_id": agent_id}
        )
        return result.deleted_count > 0

    async def save_agent(
        self,
        blueprint: AgentBlueprint,
        config_fingerprint: str,
        catalog_revision: str,
        expected_revision: int | None,
    ) -> tuple[AgentRecord, AgentVersion]:
        def write() -> tuple[dict[str, object], dict[str, object]]:
            current_doc = self._db.harness_agents.find_one({"agent_id": blueprint.id}, {"_id": 0})
            current = AgentRecord.model_validate(current_doc) if current_doc else None
            if expected_revision is not None and (current.revision if current else 0) != expected_revision:
                raise RevisionConflictError(blueprint.id)
            now = utc_now()
            number = current.current_version + 1 if current else 1
            version = AgentVersion(
                agent_id=blueprint.id,
                version=number,
                blueprint=blueprint,
                config_fingerprint=config_fingerprint,
                catalog_revision=catalog_revision,
                created_at=now,
            )
            record = AgentRecord(
                agent_id=blueprint.id,
                current_version=number,
                revision=(current.revision + 1) if current else 1,
                enabled=current.enabled if current else True,
                created_at=current.created_at if current else now,
                updated_at=now,
            )
            try:
                self._db.harness_agent_versions.insert_one(version.model_dump(mode="python"))
                self._db.harness_agents.replace_one(
                    {"agent_id": blueprint.id}, record.model_dump(mode="python"), upsert=True
                )
            except DuplicateKeyError as exc:
                raise RevisionConflictError(blueprint.id) from exc
            return record.model_dump(mode="python"), version.model_dump(mode="python")

        record_doc, version_doc = await asyncio.to_thread(write)
        return AgentRecord.model_validate(record_doc), AgentVersion.model_validate(version_doc)

    async def get_session(self, binding_id: str) -> SessionBinding | None:
        doc = await asyncio.to_thread(
            self._db.harness_sessions.find_one, {"binding_id": binding_id}, {"_id": 0}
        )
        return SessionBinding.model_validate(doc) if doc else None

    async def get_latest_session(
        self, owner_subject: str, agent_id: str, conversation_id: str
    ) -> SessionBinding | None:
        doc = await asyncio.to_thread(
            self._db.harness_sessions.find_one,
            {
                "owner_subject": owner_subject,
                "agent_id": agent_id,
                "conversation_id": conversation_id,
            },
            {"_id": 0},
            sort=[("epoch", DESCENDING)],
        )
        return SessionBinding.model_validate(doc) if doc else None

    async def create_session(self, binding: SessionBinding) -> SessionBinding:
        try:
            await asyncio.to_thread(
                self._db.harness_sessions.insert_one, binding.model_dump(mode="python")
            )
            return binding
        except DuplicateKeyError:
            current = await self.get_session(binding.binding_id)
            if current is None:
                raise
            return current

    async def update_session_provider_id(
        self, binding_id: str, provider_session_id: str
    ) -> SessionBinding:
        doc = await asyncio.to_thread(
            self._db.harness_sessions.find_one_and_update,
            {"binding_id": binding_id, "status": "active"},
            {
                "$set": {"provider_session_id": provider_session_id, "updated_at": utc_now()},
                "$inc": {"revision": 1},
            },
            projection={"_id": 0},
            return_document=ReturnDocument.AFTER,
        )
        if not doc:
            raise RevisionConflictError(binding_id)
        return SessionBinding.model_validate(doc)

    async def close_session(self, binding_id: str) -> SessionBinding:
        doc = await asyncio.to_thread(
            self._db.harness_sessions.find_one_and_update,
            {"binding_id": binding_id, "status": {"$ne": "closed"}},
            {"$set": {"status": "closed", "updated_at": utc_now()}, "$inc": {"revision": 1}},
            projection={"_id": 0},
            return_document=ReturnDocument.AFTER,
        )
        if doc:
            return SessionBinding.model_validate(doc)
        current = await self.get_session(binding_id)
        if current is None:
            raise KeyError(binding_id)
        return current

    async def set_session_interrupt(self, binding_id: str, run_id: str, interrupt: dict[str, object] | None) -> None:
        result = await asyncio.to_thread(
            self._db.harness_sessions.update_one,
            {"binding_id": binding_id, "status": "active", "active_run.run_id": run_id},
            {"$set": {"pending_interrupt": interrupt, "resume_run_id": None, "updated_at": utc_now()}},
        )
        if result.matched_count != 1:
            raise RevisionConflictError(binding_id)

    async def admit_run(self, run: RunRecord) -> tuple[RunRecord, bool]:
        def admit() -> tuple[RunRecord, bool]:
            key = {
                "owner_subject": run.owner_subject, "agent_id": run.agent_id,
                "conversation_id": run.conversation_id, "client_request_id": run.client_request_id,
            }
            def existing_request() -> RunRecord | None:
                if not run.client_request_id:
                    return None
                doc = self._db.harness_runs.find_one(key, {"_id": 0, "pending_event": 0})
                if not doc:
                    pending = self._db.harness_sessions.find_one(
                        {f"active_run.{field}": value for field, value in key.items()}, {"_id": 0, "active_run": 1}
                    )
                    doc = pending.get("active_run") if pending else None
                if doc:
                    existing = RunRecord.model_validate(doc)
                    if existing.request_fingerprint != run.request_fingerprint:
                        raise RunAdmissionError("Request ID was already used with different input")
                    return existing
                return None

            existing = existing_request()
            if existing:
                return existing, False
            # The reservation and its recovery snapshot share the binding's
            # document, so clear and competing replicas use the same fence.
            command_guard = (
                {"pending_interrupt.run_id": run.resumes_run_id, "pending_interrupt.interrupt_id": run.interrupt_id}
                if run.resumes_run_id else {} if run.command in {"rewind", "reconcile"} else {"pending_interrupt": None}
            )
            try:
                claimed = self._db.harness_sessions.find_one_and_update(
                    {"binding_id": run.binding_id, "status": "active", "active_run": None, **command_guard},
                    {"$set": {"active_run": run.model_dump(mode="python"), "last_run_id": run.run_id, "dispatch_started": False,
                              "resume_run_id": run.run_id if run.resumes_run_id else None, "updated_at": utc_now()}},
                    return_document=ReturnDocument.AFTER,
                )
            except DuplicateKeyError as exc:
                raise RunAdmissionError("Native thread already has an active producer") from exc
            if not claimed:
                existing = existing_request()
                if existing:
                    return existing, False
                raise RunAdmissionError("Session is closed or already has an active run")
            try:
                self._db.harness_runs.insert_one(run.model_dump(mode="python"))
            except DuplicateKeyError:
                self._db.harness_sessions.update_one(
                    {"binding_id": run.binding_id, "active_run.run_id": run.run_id},
                    {"$set": {"active_run": None}},
                )
                existing = existing_request()
                if existing:
                    return existing, False
                raise
            return run, True

        return await asyncio.to_thread(admit)

    async def claim_dispatch(self, binding_id: str, run_id: str) -> bool:
        # This conditional write is the dispatch admission point. Closing the
        # binding first prevents a producer still preparing its prompt from starting.
        result = await asyncio.to_thread(
            self._db.harness_sessions.update_one,
            {"binding_id": binding_id, "status": "active", "active_run.run_id": run_id, "dispatch_started": False},
            {"$set": {"dispatch_started": True, "updated_at": utc_now()}},
        )
        return result.modified_count == 1

    async def release_run(self, binding_id: str, run_id: str) -> None:
        # A failed dispatched approval may already have executed a tool. Fence it
        # rather than replaying that approval on an uncertain native checkpoint.
        await asyncio.to_thread(
            self._db.harness_sessions.update_one,
            {"binding_id": binding_id, "status": "active", "active_run.run_id": run_id, "resume_run_id": run_id, "dispatch_started": True},
            {"$set": {"status": "degraded"}},
        )
        await asyncio.to_thread(
            self._db.harness_sessions.update_one,
            {"binding_id": binding_id, "active_run.run_id": run_id},
            {"$set": {"active_run": None, "dispatch_started": False, "resume_run_id": None, "updated_at": utc_now()}},
        )

    async def create_run(self, run: RunRecord) -> RunRecord:
        try:
            await asyncio.to_thread(self._db.harness_runs.insert_one, run.model_dump(mode="python"))
        except DuplicateKeyError as exc:
            raise RevisionConflictError(run.run_id) from exc
        return run

    async def find_run_request(self, owner: str, agent_id: str, conversation_id: str, request_id: str) -> RunRecord | None:
        query = {"owner_subject": owner, "agent_id": agent_id, "conversation_id": conversation_id, "client_request_id": request_id}
        doc = await asyncio.to_thread(self._db.harness_runs.find_one, query, {"_id": 0, "pending_event": 0})
        if doc is None:
            binding = await asyncio.to_thread(self._db.harness_sessions.find_one, {
                "owner_subject": owner, "agent_id": agent_id, "conversation_id": conversation_id,
                "active_run.client_request_id": request_id,
            })
            doc = binding.get("active_run") if binding else None
        return RunRecord.model_validate(doc) if doc else None

    async def get_run(self, run_id: str) -> RunRecord | None:
        def read() -> RunRecord | None:
            doc = self._db.harness_runs.find_one({"run_id": run_id}, {"_id": 0, "pending_event": 0})
            if not doc:
                binding = self._db.harness_sessions.find_one({"active_run.run_id": run_id})
                if binding:
                    doc = binding["active_run"]
                    self._db.harness_runs.update_one({"run_id": run_id}, {"$setOnInsert": doc}, upsert=True)
            return RunRecord.model_validate(doc) if doc else None
        return await asyncio.to_thread(read)

    async def get_latest_conversation_run(self, agent_id: str, conversation_id: str) -> RunRecord | None:
        def read() -> RunRecord | None:
            query = {"agent_id": agent_id, "conversation_id": conversation_id}
            doc = self._db.harness_runs.find_one(query, {"_id": 0, "pending_event": 0}, sort=[("created_at", DESCENDING)])
            reserved = self._db.harness_sessions.find_one(
                {**query, "active_run.run_id": {"$exists": True}},
                {"active_run": 1}, sort=[("active_run.created_at", DESCENDING)],
            )
            candidates = [RunRecord.model_validate(value) for value in (doc, (reserved or {}).get("active_run")) if value]
            return max(candidates, key=lambda run: run.created_at) if candidates else None

        latest = await asyncio.to_thread(read)
        return await self.get_run(latest.run_id) if latest else None

    async def request_cancellation(self, run_id: str) -> RunRecord | None:
        # Materialize a reservation snapshot before updating the durable request.
        if await self.get_run(run_id) is None:
            return None
        await asyncio.to_thread(
            self._db.harness_runs.update_one,
            {"run_id": run_id, "status": {"$nin": [status.value for status in TERMINAL_RUN_STATUSES]}},
            {"$set": {"cancellation_requested": True, "updated_at": utc_now()}},
        )
        return await self.get_run(run_id)

    async def get_active_run(
        self, owner_subject: str, agent_id: str, conversation_id: str
    ) -> RunRecord | None:
        doc = await asyncio.to_thread(
            self._db.harness_runs.find_one,
            {
                "owner_subject": owner_subject,
                "agent_id": agent_id,
                "conversation_id": conversation_id,
                "status": {"$in": [RunStatus.QUEUED.value, RunStatus.RUNNING.value]},
            },
            {"_id": 0, "pending_event": 0},
            sort=[("created_at", DESCENDING)],
        )
        return RunRecord.model_validate(doc) if doc else None

    async def update_run_provider_id(self, run_id: str, provider_session_id: str) -> None:
        await asyncio.to_thread(
            self._db.harness_runs.update_one,
            {"run_id": run_id},
            {"$set": {"provider_session_id": provider_session_id, "updated_at": utc_now()}},
        )

    def _materialize_pending_event(self, run: dict[str, object]) -> None:
        pending = run.get("pending_event")
        if not isinstance(pending, dict):
            return
        key = {"run_id": pending["run_id"], "sequence": pending["sequence"]}
        try:
            _retry_replay_write(lambda: self._db.harness_events.update_one(key, {"$setOnInsert": pending}, upsert=True))
        except DuplicateKeyError:
            if not self._db.harness_events.find_one(key):
                raise
        _retry_replay_write(lambda: self._db.harness_runs.update_one(
            {"run_id": pending["run_id"], "pending_event.sequence": pending["sequence"]},
            {"$unset": {"pending_event": ""}},
        ))

    async def append_event(
        self, run_id: str, event_type: str, data: dict[str, object], status: RunStatus | None = None
    ) -> RunEvent:
        def append() -> RunEvent:
            while True:
                run = self._db.harness_runs.find_one({"run_id": run_id})
                if not run:
                    raise KeyError(run_id)
                if run.get("pending_event"):
                    self._materialize_pending_event(run)
                    continue
                if RunStatus(run["status"]) in TERMINAL_RUN_STATUSES:
                    tail = self._db.harness_events.find_one({"run_id": run_id, "sequence": run["last_sequence"]}, {"_id": 0})
                    if not tail:
                        raise ReplayGapError("The terminal replay tail is missing or expired")
                    return RunEvent.model_validate(tail)
                event = RunEvent(run_id=run_id, sequence=run["last_sequence"] + 1, event_type=event_type, data=data)
                # Publish the head, status and recoverable payload together.
                # Readers finish interrupted appends on standalone MongoDB too.
                values = {
                    "last_sequence": event.sequence, "updated_at": utc_now(),
                    "pending_event": event.model_dump(mode="python"),
                }
                if status is not None:
                    values["status"] = status.value
                committed = _retry_replay_write(lambda: self._db.harness_runs.find_one_and_update(
                    {"run_id": run_id, "last_sequence": run["last_sequence"], "pending_event": {"$exists": False}},
                    {"$set": values}, return_document=ReturnDocument.AFTER,
                ))
                if committed:
                    self._materialize_pending_event(committed)
                    return event

        return await asyncio.to_thread(append)

    async def list_events(self, run_id: str, after: int) -> list[RunEvent]:
        def read() -> list[RunEvent]:
            run = self._db.harness_runs.find_one({"run_id": run_id}, {"_id": 0})
            if not run:
                raise KeyError(run_id)
            self._materialize_pending_event(run)
            run.pop("pending_event", None)
            events = [RunEvent.model_validate(doc) for doc in self._db.harness_events.find(
                {"run_id": run_id, "sequence": {"$gt": after}}, {"_id": 0}
            ).sort("sequence", ASCENDING)]
            validate_replay(RunRecord.model_validate(run), after, events)
            return events

        return await asyncio.to_thread(read)

    async def wait_for_events(self, run_id: str, after: int, timeout: float) -> list[RunEvent]:
        deadline = asyncio.get_running_loop().time() + timeout
        while True:
            events = await self.list_events(run_id, after)
            if events or asyncio.get_running_loop().time() >= deadline:
                return events
            await asyncio.sleep(min(0.25, max(0.0, deadline - asyncio.get_running_loop().time())))
