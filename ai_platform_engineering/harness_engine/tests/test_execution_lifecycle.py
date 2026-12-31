from __future__ import annotations

import time
from collections.abc import AsyncIterator
from importlib import import_module
from importlib.util import find_spec
from unittest.mock import AsyncMock

import mongomock
import pytest
from fastapi.testclient import TestClient

from harness_engine.adapters.deep_agents import DeepAgentsAdapter, DeepAgentsSessionManager
from harness_engine.config import Settings
from harness_engine.main import create_app
from harness_engine.models import (
    AgentBlueprint,
    AgentRecord,
    AgentVersion,
    CanonicalEventDraft,
    CapabilityLevel,
    CapabilityResult,
    RunContext,
    TurnOutcome,
)
from harness_engine.repository import InMemoryRunRepository, MongoRunRepository
from harness_engine.sessions import ProviderSessionContext
from tests.conftest import FakeHarnessAdapter, auth_headers, blueprint


class PausingAdapter(FakeHarnessAdapter):
    async def cancel_run(self, run_id: str) -> bool:
        return True

    @property
    def descriptor(self):
        descriptor = super().descriptor
        return descriptor.model_copy(
            update={
                "contract_version": 2,
                "capabilities": {
                    **descriptor.capabilities,
                    "human_input.resume": CapabilityResult(level=CapabilityLevel.NATIVE),
                },
            }
        )

    async def execute(self, context: RunContext) -> AsyncIterator[CanonicalEventDraft | TurnOutcome]:
        self.calls.append(context)
        if context.turn.command == "start":
            yield CanonicalEventDraft(event_type="content.delta", data={"text": "Choose a value"})
            yield TurnOutcome(
                status="paused",
                interrupt={
                    "interrupt_id": "approval-example",
                    "interrupt_type": "form_input",
                    "fields": [{"field_name": "value", "required": True}],
                },
            )
        else:
            yield TurnOutcome(status="completed", result={"content": context.turn.resume_data["values"]["value"]})


def wait_for_run(client: TestClient, run_id: str) -> dict:
    for _ in range(200):
        run = client.get(f"/api/v1/runs/{run_id}", headers=auth_headers()).json()["data"]
        if run["status"] not in {"queued", "running"}:
            return run
        time.sleep(0.01)
    raise AssertionError("Run did not terminate")


@pytest.mark.skipif(find_spec("dynamic_agents") is None, reason="Requires the deep-agents extra")
@pytest.mark.parametrize("durable", [False, True])
def test_seed_refresh_applies_only_to_new_unpinned_chats(
    settings: Settings, monkeypatch: pytest.MonkeyPatch, durable: bool
) -> None:
    models = import_module("dynamic_agents.models")
    agent = models.DynamicAgentConfig(
        _id="agent-example",
        name="Example",
        owner_id="system",
        config_driven=True,
        system_prompt="Look up a request.",
        allowed_tools={"example": ["lookup"]},
        model={"id": "example-model", "provider": "example"},
    )
    mongo = mongomock.MongoClient(tz_aware=True)
    monkeypatch.setattr("harness_engine.repository.MongoClient", lambda *args, **kwargs: mongo)
    repository = MongoRunRepository("mongodb://example.test", "example", 3600) if durable else InMemoryRunRepository()
    adapter = DeepAgentsAdapter()
    monkeypatch.setattr(adapter.runtime, "initialize", AsyncMock())
    monkeypatch.setattr(adapter.runtime.mongo, "get_agent", lambda agent_id: agent)
    calls: list[RunContext] = []

    async def execute(context: RunContext) -> AsyncIterator[TurnOutcome]:
        calls.append(context)
        yield TurnOutcome(status="completed")

    monkeypatch.setattr(adapter.runtime, "execute", execute)
    settings.deep_agents_enabled = True
    app = create_app(settings=settings, repository=repository, adapters=[adapter])
    headers = {**auth_headers(), "X-Harness-Caller-Token": "example"}

    with TestClient(app) as client:

        def start(conversation: str, version: int | None = None) -> RunContext:
            response = client.post(
                "/api/v1/runs",
                headers=headers,
                json={"agent_id": agent.id, "conversation_id": conversation, "agent_version": version, "message": "hello"},
            )
            assert response.status_code == 202, response.text
            assert wait_for_run(client, response.json()["data"]["run_id"])["status"] == "completed"
            return calls[-1]

        save = repository.save_agent

        async def concurrent_save(
            draft: AgentBlueprint,
            fingerprint: str,
            catalog: str,
            revision: int | None,
        ) -> tuple[AgentRecord, AgentVersion]:
            # A second replica commits the identical seed between the read and the write.
            await save(draft, fingerprint, catalog, revision)
            return await save(draft, fingerprint, catalog, revision)

        with monkeypatch.context() as race:
            race.setattr(repository, "save_agent", concurrent_save)
            assert start("original").binding.agent_version == 1
            agent.system_prompt = "Collect the request form first."
            agent.allowed_tools = {"example": ["lookup", "submit"]}
            updated = start("new")
        assert updated.prompt.system == agent.system_prompt
        assert updated.blueprint.harness.options["runtime"]["allowed_tools"] == agent.allowed_tools
        assert updated.binding.agent_version == 2
        assert start("unchanged").binding.agent_version == 2
        assert start("original").prompt.system == "Look up a request."
        assert start("explicit", 1).binding.agent_version == 1

        agent.allowed_tools = {"example": ["lookup"]}
        restricted = start("restricted")
        assert restricted.binding.agent_version == 3
        assert restricted.blueprint.harness.options["runtime"]["allowed_tools"] == agent.allowed_tools

        # A model-only seed change preserves the operator's Engine limits and approval policy.
        draft = restricted.blueprint.model_dump(mode="json")
        draft["limits"]["max_tool_calls"] = 5
        draft["tools"]["approval_policy"] = "always"
        published = client.put(
            f"/api/v1/agents/{agent.id}", headers=headers, json={"blueprint": draft, "expected_revision": 3}
        )
        assert published.status_code == 200
        agent.model = agent.model.model_copy(update={"id": "updated-model"})
        refreshed = start("model-update").blueprint
        assert refreshed.model.id == refreshed.harness.options["runtime"]["model"]["id"] == "updated-model"
        assert refreshed.limits.max_tool_calls == 5
        assert refreshed.tools.approval_policy == "always"
        assert refreshed.harness.options["runtime"]["allowed_tools"] == agent.allowed_tools

        agent.enabled = False
        rejected = client.post(
            "/api/v1/runs", headers=headers, json={"agent_id": agent.id, "conversation_id": "disabled", "message": "hello"}
        )
        assert rejected.status_code == 409
        agent.enabled = True
        agent.system_prompt = "Unpublished edit"
        agent.execution_harness_id = "dynamic_agents"
        assert start("published").binding.agent_version == 5
        agent.execution_harness_id = None
        agent.config_driven = False
        assert start("manual").binding.agent_version == 5


@pytest.mark.parametrize("durable", [False, True])
def test_pause_resume_replay_and_approval_deduplication(settings, monkeypatch, durable: bool) -> None:
    mongo = mongomock.MongoClient(tz_aware=True)
    monkeypatch.setattr("harness_engine.repository.MongoClient", lambda *args, **kwargs: mongo)
    repository = MongoRunRepository("mongodb://example.test", "example", 3600) if durable else None
    adapter = PausingAdapter()
    app = create_app(settings=settings, repository=repository, adapters=[adapter])
    with TestClient(app) as client:
        assert (
            client.put(
                "/api/v1/agents/agent-example", headers=auth_headers(), json={"blueprint": blueprint()}
            ).status_code
            == 200
        )
        started = client.post(
            "/api/v1/runs",
            headers=auth_headers(),
            json={
                "agent_id": "agent-example",
                "conversation_id": "conversation-example",
                "message": "Ask me",
                "turn_id": "turn-example",
                "client_request_id": "start-example",
            },
        ).json()["data"]
        assert started["turn_id"] == "turn-example"
        paused = wait_for_run(client, started["run_id"])
        assert paused["status"] == "paused"
        events = client.get(f"/api/v1/runs/{paused['run_id']}/events", headers=auth_headers()).json()["data"]["events"]
        assert events[-1]["event_type"] == "run.paused"
        assert not any(event["event_type"] == "run.completed" for event in events)
        assert (
            client.post(
                "/api/v1/runs",
                headers=auth_headers(),
                json={
                    "agent_id": "agent-example",
                    "conversation_id": "conversation-example",
                    "message": "Unrelated start",
                },
            ).status_code
            == 409
        )
        resume = {
            "agent_id": "agent-example",
            "conversation_id": "conversation-example",
            "command": "resume",
            "resumes_run_id": paused["run_id"],
            "interrupt_id": "approval-example",
            "client_request_id": "resume-example",
            "resume_data": {"type": "form_input", "values": {"value": "selected"}},
        }
        rejected = client.post(
            "/api/v1/runs", headers=auth_headers(), json={**resume, "interrupt_id": "other-interrupt"}
        )
        assert rejected.status_code == 409
        resumed = client.post("/api/v1/runs", headers=auth_headers(), json=resume).json()["data"]
        assert wait_for_run(client, resumed["run_id"])["status"] == "completed"
        replayed = client.post("/api/v1/runs", headers=auth_headers(), json=resume).json()["data"]
        assert replayed["run_id"] == resumed["run_id"]
        assert len(adapter.calls) == 2
        # A second key cannot replay a consumed approval, even after completion.
        assert (
            client.post(
                "/api/v1/runs", headers=auth_headers(), json={**resume, "client_request_id": "replayed-approval"}
            ).status_code
            == 409
        )
        assert (
            client.get(
                f"/api/v1/runs/{resumed['run_id']}",
                headers={**auth_headers(), "X-Harness-Engine-Subject": "another-user"},
            ).status_code
            == 404
        )
        assert client.get(f"/api/v1/runs/{paused['run_id']}/events/stream", headers=auth_headers()).text.endswith(
            "\n\n"
        )


@pytest.mark.asyncio
async def test_deep_agents_adopts_native_thread_and_rotates_only_after_clear() -> None:
    manager = DeepAgentsSessionManager()
    first = await manager.open(
        ProviderSessionContext("binding-example", "agent-example", 1, "legacy-thread", "existing", 0)
    )
    second = await manager.open(
        ProviderSessionContext("binding-next", "agent-example", 2, "legacy-thread", "existing", 1)
    )
    assert first.provider_session_id == "legacy-thread"
    assert second.provider_session_id != first.provider_session_id
    assert first.checkpoint_strategy == second.checkpoint_strategy == "langgraph"


def test_invalid_blueprint_returns_serializable_validation_details(settings) -> None:
    app = create_app(settings=settings, adapters=[FakeHarnessAdapter()])
    with TestClient(app) as client:
        invalid = blueprint()
        invalid["memory"] = {"enabled": True}
        response = client.put("/api/v1/agents/agent-example", headers=auth_headers(), json={"blueprint": invalid})
        assert response.status_code == 422
        assert response.json()["detail"]["issues"][0]["severity"] == "error"


def test_stop_after_rewind_commit_preserves_the_committed_checkpoint(settings) -> None:
    repository = InMemoryRunRepository()

    class CommittedRewindAdapter(PausingAdapter):
        @property
        def descriptor(self):
            descriptor = super().descriptor
            return descriptor.model_copy(update={"capabilities": {
                **descriptor.capabilities, "thread.rewind": CapabilityResult(level=CapabilityLevel.NATIVE),
            }})

        async def execute(self, context: RunContext) -> AsyncIterator[CanonicalEventDraft | TurnOutcome]:
            await repository.request_cancellation(context.turn.run_id)
            yield TurnOutcome(status="completed", result={"checkpoint_id": "committed-example"})

    app = create_app(settings=settings, repository=repository, adapters=[CommittedRewindAdapter()])
    with TestClient(app) as client:
        client.put("/api/v1/agents/agent-example", headers=auth_headers(), json={"blueprint": blueprint()})
        response = client.post("/api/v1/runs", headers=auth_headers(), json={
            "agent_id": "agent-example", "conversation_id": "conversation-example",
            "command": "rewind", "turn_id": "turn-example",
            "rewind_data": {"message_content": "example", "content_occurrence": 1},
        })
        assert response.status_code == 202, response.text
        run = wait_for_run(client, response.json()["data"]["run_id"])
        assert run["status"] == "completed"
        events = client.get(f"/api/v1/runs/{run['run_id']}/events", headers=auth_headers()).json()["data"]["events"]
        assert any(event["event_type"] == "result.updated" and event["data"]["checkpoint_id"] == "committed-example" for event in events)
        assert events[-1]["event_type"] == "run.completed"
