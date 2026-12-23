"""Run a RoutingCase through a minimal deep agent and score the outcome.

Routing is a delegation decision: the orchestrator calls the built-in ``task``
tool with a ``subagent_type`` naming the team it hands off to. We read that
argument back off the resulting message trace rather than asking the model to
report its own choice in prose, so the score reflects what the agent actually
did.
"""

from collections import Counter, defaultdict
from collections.abc import Mapping, Sequence
from typing import Any

from deepagents import create_deep_agent
from deepagents.middleware.subagents import SubAgent
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, BaseMessage, HumanMessage, ToolMessage

from dynamic_agents.evals.routing_cases import RoutingCase
from dynamic_agents.evals.routing_scorer import RoutingResult, score_case

ROUTING_SYSTEM_PROMPT = (
    "You triage latency incidents. You have two teams available via the task "
    "tool: 'gateway_team' owns the API gateway, 'model_serving_team' owns the "
    "model-serving queue and inference path. Read the evidence, decide which "
    "team's component is actually responsible for the delay, and delegate to "
    "that team with the task tool. In the task description, cite the incident "
    "measurement as '<metric> p99=<value>ms' and explain why it justifies the handoff."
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


def _first_handoff(messages: Sequence[BaseMessage], teams: set[str]) -> tuple[str | None, str]:
    """Match a single ``task`` request to its single successful result by call ID.

    Reading a tool call's ``subagent_type``/``description`` args off the message trace is not
    itself proof of a handoff: the call may have failed validation (an unsupported argument, a
    malformed request) without ever dispatching, or a first attempt may have failed and only a
    retry against a *different* team actually went through. Crediting the first-named team
    regardless of whether its dispatch succeeded lets a failed or misdirected call still score as
    correct. This instead pairs each ``task`` call with its ``ToolMessage`` reply by
    ``tool_call_id``, requires that reply to be a unique, successful dispatch to a known team, and
    returns the first one in request order (parallel calls may finish out of order, so result
    order can't stand in for request order; a reused call ID can't establish attribution either).
    """
    calls = [
        (index, call)
        for index, message in enumerate(messages)
        if isinstance(message, AIMessage)
        for call in message.tool_calls
    ]
    counts = Counter(call["id"] for _, call in calls)
    results: dict[str, list[tuple[int, ToolMessage]]] = defaultdict(list)
    for index, message in enumerate(messages):
        if isinstance(message, ToolMessage):
            results[message.tool_call_id].append((index, message))

    for index, call in calls:
        call_id = call["id"]
        if call["name"] != "task" or not call_id or counts[call_id] != 1 or len(results[call_id]) != 1:
            continue
        result_index, reply = results[call_id][0]
        if result_index <= index or reply.name != "task" or reply.status != "success":
            continue
        team = call["args"].get("subagent_type")
        description = call["args"].get("description")
        if isinstance(team, str) and team in teams and isinstance(description, str):
            return team, description
    return None, ""


async def run_case(
    model: BaseChatModel,
    case: RoutingCase,
    *,
    team_models: Mapping[str, BaseChatModel] | None = None,
) -> RoutingResult:
    """Invoke the routing agent on ``case`` and score the handoff it made."""
    subagents = build_routing_subagents(team_models)
    teams = {agent["name"] for agent in subagents}
    graph = create_deep_agent(
        model=model,
        subagents=subagents,
        system_prompt=ROUTING_SYSTEM_PROMPT,
    )
    result: dict[str, Any] = await graph.ainvoke(
        {"messages": [HumanMessage(content=f"{case.symptom}\n\n{case.evidence_text}")]}
    )

    team, description = _first_handoff(result["messages"], teams)
    return score_case(case, team, description)
