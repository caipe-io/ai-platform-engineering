"""Proves the routing eval scorer discriminates correct from incorrect handoffs."""

from typing import Any

import pytest
from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
from langchain_core.messages import AIMessage

from dynamic_agents.evals.routing_cases import GATEWAY_DELAY
from dynamic_agents.evals.routing_harness import run_case
from dynamic_agents.evals.routing_scorer import score_case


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


@pytest.mark.asyncio
async def test_a_dispatch_that_fails_validation_earns_no_credit_for_the_team_it_named() -> None:
    # "confidence" isn't in the task tool's schema, so the real deep-agent graph's ToolNode never
    # dispatches this call and returns an error ToolMessage instead -- reproduces Sri Aradhyula's
    # PR #3648 review finding: a request that named the right team and metric but never actually
    # ran still scored handoff_correct=True under the old code, which trusted the tool_call's args
    # without checking whether the call succeeded.
    orchestrator = _FixedReplyModel(responses=[
        AIMessage(content="", tool_calls=[{
            "name": "task",
            "args": {
                "description": "gateway.inbound_queue_wait_ms p99 spiked to 3200ms",
                "subagent_type": "gateway_team",
                "confidence": "very high",
            },
            "id": "bad-call",
        }]),
        AIMessage(content="Done."),
    ])
    team_reply = _FixedReplyModel(responses=[AIMessage(content="Acknowledged.")])

    result = await run_case(
        orchestrator,
        GATEWAY_DELAY,
        team_models={"gateway_team": team_reply, "model_serving_team": team_reply},
    )

    assert result.chosen_team is None
    assert result.handoff_correct is False
    assert result.evidence_quality == "none"


@pytest.mark.asyncio
async def test_a_failed_call_followed_by_a_successful_wrong_team_retry_scores_the_team_that_actually_ran() -> None:
    # The first call names the *correct* team (gateway_team) but fails validation the same way as
    # above; the retry succeeds, but against model_serving_team. Old code set chosen_team from the
    # first-named call regardless of outcome, so this scored as a correct handoff even though the
    # only dispatch that actually ran went to the wrong team.
    orchestrator = _FixedReplyModel(responses=[
        AIMessage(content="", tool_calls=[{
            "name": "task",
            "args": {"description": "gateway evidence", "subagent_type": "gateway_team", "confidence": "high"},
            "id": "call-1",
        }]),
        AIMessage(content="", tool_calls=[{
            "name": "task",
            "args": {"description": "model-serving evidence, retrying here instead", "subagent_type": "model_serving_team"},
            "id": "call-2",
        }]),
        AIMessage(content="Done."),
    ])
    team_reply = _FixedReplyModel(responses=[AIMessage(content="Acknowledged.")])

    result = await run_case(
        orchestrator,
        GATEWAY_DELAY,
        team_models={"gateway_team": team_reply, "model_serving_team": team_reply},
    )

    assert result.chosen_team == "model_serving_team"
    assert result.handoff_correct is False


@pytest.mark.asyncio
async def test_a_metric_mentioned_only_in_the_final_answer_earns_no_evidence_credit() -> None:
    # The verified handoff's own task description carries no evidence; the metric and p99 value
    # only appear in the orchestrator's unrelated final-answer content. Reproduces Sri's second
    # finding: the old code concatenated every AIMessage.content onto cited_text, so content the
    # agent never acted on (here, text that was never part of the dispatch) could still earn
    # credit. The verified citation must come only from the dispatch that actually happened.
    orchestrator = _FixedReplyModel(responses=[
        AIMessage(content="", tool_calls=[{
            "name": "task",
            "args": {"description": "Looks like a gateway issue, handing off.", "subagent_type": "gateway_team"},
            "id": "delegate-call",
        }]),
        AIMessage(content="Delegated to gateway_team. For reference: gateway.inbound_queue_wait_ms p99=3200ms."),
    ])
    team_reply = _FixedReplyModel(responses=[AIMessage(content="Acknowledged.")])

    result = await run_case(
        orchestrator,
        GATEWAY_DELAY,
        team_models={"gateway_team": team_reply, "model_serving_team": team_reply},
    )

    assert result.chosen_team == "gateway_team"
    assert result.handoff_correct is True
    assert result.evidence_quality == "none"
    assert result.cited_text == ""


def test_an_unrelated_metric_with_a_similar_name_earns_no_evidence_credit() -> None:
    # Reproduces Sri's third finding directly against the scorer: a substring match credited
    # "other.gateway.inbound_queue_wait_ms_unrelated" because the real metric name is a substring
    # of it, and credited a sentence saying the metric was nominal because the name still appeared
    # in it somewhere.
    longer_name = score_case(GATEWAY_DELAY, "gateway_team", "other.gateway.inbound_queue_wait_ms_unrelated p99=3200ms")
    denial = score_case(GATEWAY_DELAY, "gateway_team", "gateway.inbound_queue_wait_ms was nominal throughout.")
    wrong_value = score_case(GATEWAY_DELAY, "gateway_team", "gateway.inbound_queue_wait_ms p99=90ms (nominal).")
    correct = score_case(GATEWAY_DELAY, "gateway_team", "gateway.inbound_queue_wait_ms p99=3200ms, well above baseline.")

    assert longer_name.evidence_quality == "none"
    assert denial.evidence_quality == "none"
    assert wrong_value.evidence_quality == "none"
    assert correct.evidence_quality == "full"


def test_a_denied_measurement_with_incident_p99_earns_no_evidence_credit_gateway() -> None:
    # Sri's re-review found 4 cases still awarding full credit. This covers a denied measurement
    # that immediately precedes the incident p99 value—rejection should trigger on denial words
    # ("nominal", "normal", "baseline", "unaffected", "unchanged") in the same sentence.
    from dynamic_agents.evals.routing_cases import GATEWAY_DELAY, VLLM_SERVING_QUEUE

    # Metric immediately followed by denial words, then p99 in same sentence
    denied_gateway = score_case(
        GATEWAY_DELAY,
        "gateway_team",
        "gateway.inbound_queue_wait_ms remained normal p99=3200ms. Issue elsewhere.",
    )
    denied_serving = score_case(
        VLLM_SERVING_QUEUE,
        "model_serving_team",
        "model-serving.queue_wait_ms was unaffected p99=5100ms on this occasion.",
    )

    assert denied_gateway.evidence_quality == "none", "Denial word + metric + incident p99 should not earn credit"
    assert denied_serving.evidence_quality == "none", "Denial word + metric + incident p99 should not earn credit"


def test_a_baseline_value_instead_of_incident_p99_earns_no_evidence_credit_gateway() -> None:
    # Cites a baseline/normal p99 value instead of the incident value.
    # Should be rejected because the actual observed value is different.
    from dynamic_agents.evals.routing_cases import GATEWAY_DELAY, VLLM_SERVING_QUEUE

    # Metric with wrong p99 value (baseline, not incident)
    baseline_gateway = score_case(
        GATEWAY_DELAY,
        "gateway_team",
        "gateway.inbound_queue_wait_ms p99=90ms baseline, unaffected by the problem.",
    )
    baseline_serving = score_case(
        VLLM_SERVING_QUEUE,
        "model_serving_team",
        "model-serving.queue_wait_ms p99=1200ms is normal, the incident didn't affect it.",
    )

    assert baseline_gateway.evidence_quality == "none", "Baseline p99 value instead of incident should not earn credit"
    assert baseline_serving.evidence_quality == "none", "Baseline p99 value instead of incident should not earn credit"
