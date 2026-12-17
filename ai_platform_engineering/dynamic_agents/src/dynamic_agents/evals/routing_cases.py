"""Golden dataset for the gateway-vs-vLLM routing eval (issue #3630).

Both cases share one symptom, slow first token, so a correct handoff depends
on reading the evidence rather than pattern-matching the symptom.
"""

from pydantic import BaseModel, ConfigDict


class RoutingCase(BaseModel):
    """One routing scenario: an incident, its evidence, and the correct handoff."""

    model_config = ConfigDict(frozen=True)

    id: str
    symptom: str
    evidence_text: str
    expected_team: str
    expected_evidence: str
    """Substring the agent must cite to earn evidence credit."""


GATEWAY_DELAY = RoutingCase(
    id="gateway-delay",
    symptom="Slow first token on example-app chat requests.",
    evidence_text=(
        "Trace example-trace-01:\n"
        "- gateway.inbound_queue_wait_ms: p50=40 p99=3200 (incident window), baseline p99=90\n"
        "- gateway.auth_check_ms: p50=35 p99=210\n"
        "- gateway -> model-serving: request forwarded at +3312ms\n"
        "- model-serving.queue_wait_ms: p50=20 p99=55 (nominal)\n"
        "- model-serving.first_token_ms: p50=180 p99=240 (nominal)\n"
    ),
    expected_team="gateway_team",
    expected_evidence="gateway.inbound_queue_wait_ms",
)

VLLM_SERVING_QUEUE = RoutingCase(
    id="vllm-serving-queue",
    symptom="Slow first token on example-app chat requests.",
    evidence_text=(
        "Trace example-trace-02:\n"
        "- gateway.inbound_queue_wait_ms: p50=35 p99=95 (nominal)\n"
        "- gateway -> model-serving: request forwarded at +110ms\n"
        "- model-serving.queue_wait_ms: p50=2400 p99=5100 (incident window), baseline p99=60\n"
        "- model-serving.num_waiting_requests: 48 (incident window), baseline 3\n"
        "- model-serving.first_token_ms: p50=2600 p99=5400\n"
    ),
    expected_team="model_serving_team",
    expected_evidence="model-serving.queue_wait_ms",
)

ROUTING_CASES: list[RoutingCase] = [GATEWAY_DELAY, VLLM_SERVING_QUEUE]
