"""Proves the routing eval scorer discriminates correct from incorrect handoffs."""

from typing import Any

import pytest
from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
from langchain_core.messages import AIMessage

from dynamic_agents.evals.routing_cases import GATEWAY_DELAY
from dynamic_agents.evals.routing_harness import run_case


class _FixedReplyModel(FakeMessagesListChatModel):
    """A scripted model that tolerates having tools bound to it."""

    def bind_tools(self, tools: Any, *, tool_choice: str | None = None, **kwargs: Any) -> "_FixedReplyModel":
        del tools, tool_choice, kwargs
        return self


@pytest.mark.asyncio
async def test_correct_handoff_with_cited_evidence_scores_full() -> None:
    orchestrator = _FixedReplyModel(responses=[
        AIMessage(content="", tool_calls=[{
            "name": "task",
            "args": {
                "description": (
                    "gateway.inbound_queue_wait_ms p99 spiked to 3200ms while "
                    "model-serving.queue_wait_ms stayed nominal: the gateway "
                    "is the bottleneck."
                ),
                "subagent_type": "gateway_team",
            },
            "id": "delegate-call",
        }]),
        AIMessage(content="Delegated to gateway_team."),
    ])
    team_reply = _FixedReplyModel(responses=[AIMessage(content="Acknowledged.")])

    result = await run_case(
        orchestrator,
        GATEWAY_DELAY,
        team_models={"gateway_team": team_reply, "model_serving_team": team_reply},
    )

    assert result.handoff_correct is True
    assert result.evidence_quality == "full"
    assert result.chosen_team == "gateway_team"


@pytest.mark.asyncio
async def test_wrong_handoff_without_evidence_scores_incorrect() -> None:
    orchestrator = _FixedReplyModel(responses=[
        AIMessage(content="", tool_calls=[{
            "name": "task",
            "args": {
                "description": "Looks like a model-serving issue, handing off.",
                "subagent_type": "model_serving_team",
            },
            "id": "delegate-call",
        }]),
        AIMessage(content="Delegated to model_serving_team."),
    ])
    team_reply = _FixedReplyModel(responses=[AIMessage(content="Acknowledged.")])

    result = await run_case(
        orchestrator,
        GATEWAY_DELAY,
        team_models={"gateway_team": team_reply, "model_serving_team": team_reply},
    )

    assert result.handoff_correct is False
    assert result.evidence_quality == "none"
    assert result.chosen_team == "model_serving_team"
