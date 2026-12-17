"""Scoring for the routing eval: handoff correctness and evidence quality are
tracked independently so a correct destination with no supporting evidence is
distinguishable from a well-evidenced decision."""

import re
from typing import Literal

from pydantic import BaseModel

from dynamic_agents.evals.routing_cases import RoutingCase

EvidenceQuality = Literal["full", "none"]


class RoutingResult(BaseModel):
    case_id: str
    chosen_team: str | None
    cited_text: str
    handoff_correct: bool
    evidence_quality: EvidenceQuality


def _verified_citation(case: RoutingCase, description: str) -> str:
    """Recognize a metric and its incident p99 together, including the dataset's p50/p99 format.

    A plain substring match on the metric name alone lets a model earn evidence credit by citing
    an unrelated metric with a similar name (e.g. "other.gateway.inbound_queue_wait_ms_unrelated"),
    or by citing the metric name in a sentence that says it was nominal. Checking the metric and
    its incident p99 value together means credit requires citing the actual observation, not just
    the identifier.
    """
    metric = re.escape(case.expected_evidence)
    value = case.expected_p99_ms
    observation = (
        rf"(?<![\w.-]){metric}(?:[ \t]*:[ \t]*|[ \t]+)"
        r"(?:p50[ \t]*=[ \t]*[0-9]+[ \t]+)?p99[ \t]*(?:=|:|spiked to)[ \t]*"
        rf"(?:{value}|{value:,})(?:[ \t]*ms\b|(?=[ \t]*(?:$|[;()]|[.,](?!\d))))"
    )
    if not re.search(observation, description, re.IGNORECASE | re.MULTILINE):
        return ""
    # Return only the verified observation, never arbitrary model text or reasoning blocks.
    return f"{case.expected_evidence} p99={value}ms"


def score_case(case: RoutingCase, chosen_team: str | None, cited_text: str) -> RoutingResult:
    """Score one case's outcome against its expected team and evidence.

    ``cited_text`` should be the verified handoff's own description (see
    ``routing_harness._first_handoff``), not a dump of every message the agent produced, so that
    citing a fact in the delegation that actually happened is what earns credit.
    """
    handoff_correct = chosen_team == case.expected_team
    citation = _verified_citation(case, cited_text) if chosen_team is not None else ""
    return RoutingResult(
        case_id=case.id,
        chosen_team=chosen_team,
        cited_text=citation,
        handoff_correct=handoff_correct,
        evidence_quality="full" if citation else "none",
    )
