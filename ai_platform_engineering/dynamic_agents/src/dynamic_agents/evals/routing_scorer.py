"""Scoring for the routing eval: handoff correctness and evidence quality are
tracked independently so a correct destination with no supporting evidence is
distinguishable from a well-evidenced decision."""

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


def score_case(case: RoutingCase, chosen_team: str | None, cited_text: str) -> RoutingResult:
    """Score one case's outcome against its expected team and evidence.

    ``cited_text`` should be the agent's own words (its delegation rationale
    and/or final answer), not the raw evidence_text it was given, so that
    citing a fact is what earns credit rather than that fact simply having
    appeared somewhere in the prompt.
    """
    handoff_correct = chosen_team == case.expected_team
    evidence_quality: EvidenceQuality = (
        "full" if case.expected_evidence.lower() in cited_text.lower() else "none"
    )
    return RoutingResult(
        case_id=case.id,
        chosen_team=chosen_team,
        cited_text=cited_text,
        handoff_correct=handoff_correct,
        evidence_quality=evidence_quality,
    )
