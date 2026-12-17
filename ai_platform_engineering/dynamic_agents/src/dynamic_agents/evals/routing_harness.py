"""Run a RoutingCase through a minimal deep agent and score the outcome.

Routing is a delegation decision: the orchestrator calls the built-in ``task``
tool with a ``subagent_type`` naming the team it hands off to. We read that
argument back off the resulting message trace rather than asking the model to
report its own choice in prose, so the score reflects what the agent actually
did.
"""

from collections.abc import Mapping
from typing import Any

from deepagents import create_deep_agent
from deepagents.middleware.subagents import SubAgent
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, HumanMessage

from dynamic_agents.evals.routing_cases import RoutingCase
from dynamic_agents.evals.routing_scorer import RoutingResult, score_case

ROUTING_SYSTEM_PROMPT = (
    "You triage latency incidents. You have two teams available via the task "
    "tool: 'gateway_team' owns the API gateway, 'model_serving_team' owns the "
    "model-serving queue and inference path. Read the evidence, decide which "
    "team's component is actually responsible for the delay, and delegate to "
    "that team with the task tool. In the task description, cite the specific "
    "metric name and values that justify the handoff."
)

GATEWAY_TEAM_DESCRIPTION = "Owns the API gateway: auth, routing, inbound queueing."
MODEL_SERVING_TEAM_DESCRIPTION = "Owns the model-serving queue and inference path."


def build_routing_subagents(team_models: Mapping[str, BaseChatModel] | None = None) -> list[SubAgent]:
    """Build the two stub team subagents used by the routing eval.

    ``team_models`` lets a caller pin each team to its own fixed-reply model
    so a scripted test of the orchestrator's delegation choice doesn't also
    consume turns from the orchestrator's own fake model script. When omitted,
    each team inherits the parent's model (the realistic configuration for a
    real evaluation run).
    """
    team_models = team_models or {}
    subagents: list[SubAgent] = [
        {"name": "gateway_team", "description": GATEWAY_TEAM_DESCRIPTION},
        {"name": "model_serving_team", "description": MODEL_SERVING_TEAM_DESCRIPTION},
    ]
    for subagent in subagents:
        model = team_models.get(subagent["name"])
        if model is not None:
            subagent["model"] = model
    return subagents


async def run_case(
    model: BaseChatModel,
    case: RoutingCase,
    *,
    team_models: Mapping[str, BaseChatModel] | None = None,
) -> RoutingResult:
    """Invoke the routing agent on ``case`` and score the handoff it made."""
    graph = create_deep_agent(
        model=model,
        subagents=build_routing_subagents(team_models),
        system_prompt=ROUTING_SYSTEM_PROMPT,
    )
    result: dict[str, Any] = await graph.ainvoke(
        {"messages": [HumanMessage(content=f"{case.symptom}\n\n{case.evidence_text}")]}
    )

    chosen_team: str | None = None
    cited_text_parts: list[str] = []
    for message in result["messages"]:
        if not isinstance(message, AIMessage):
            continue
        for tool_call in message.tool_calls:
            if tool_call["name"] != "task":
                continue
            cited_text_parts.append(str(tool_call["args"].get("description", "")))
            if chosen_team is None:
                chosen_team = tool_call["args"].get("subagent_type")
        if message.content:
            cited_text_parts.append(str(message.content))

    return score_case(case, chosen_team, "\n".join(cited_text_parts))
