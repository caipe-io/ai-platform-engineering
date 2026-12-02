import json
from pathlib import Path

import pytest

from dynamic_agents.services import cognition_protocol_runner as runner
from dynamic_agents.services.accord_verification import eligible_checks, owned_holdings


@pytest.mark.parametrize(
    "skill,args",
    [
        ("accord-initiator", ["verify", "--responses", "/tmp/private"]),
        ("accord-initiator", ["handle", "--required-knowledge", "[]"]),
        ("accord-initiator", ["handle", "--objective-clauses", '[{"criterion": "example"}]']),
        ("accord-initiator", ["handle", "--objective-clauses", '[" "]']),
        ("accord-initiator", ["handle", "--verification-owners", '["github"]']),
        ("accord-initiator", ["handle", "--verification-owners", '{"Clause": "../github"}']),
        ("accord-initiator", ["execution-message", "--assignment-file=/tmp/private"]),
        ("accord-initiator", ["status", "--state", "/tmp/private"]),
        ("concord-receiver", ["receive", "--state-dir", "/tmp/private"]),
        ("concord-receiver", ["wait"]),
    ],
)
def test_runner_forbids_path_reads_and_unbounded_commands(skill: str, args: list[str]) -> None:
    with pytest.raises(ValueError):
        runner._validate_args(skill, args, "")


def test_runner_preserves_text_and_canonicalizes_json() -> None:
    assert runner._validate_args(
        "concord-initiator",
        ["start", "--context", "@/tmp/private"],
        "",
    ) == ["start", "--context=@@/tmp/private"]
    assert runner._validate_args(
        "accord-initiator",
        ["verify", "--responses", " {} ", "--required-knowledge=-"],
        '["A live observation"]',
    ) == ["verify", "--responses={}", "--required-knowledge=-"]


def test_accord_requires_criteria_before_recording_replies(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    script = tmp_path / "accord_initiator.py"
    reply = ["handle", "--agent=specialist", "--reply=example"]
    criteria = [
        '--required-knowledge=["A live observation"]',
        '--objective-clauses=["Verify the observation"]',
    ]
    plan = {"A live observation": "specialist", "Verify the observation": "specialist"}
    plan_arg = f"--verification-owners={json.dumps(plan)}"
    delegates = frozenset({"specialist", "other"})
    state_path = tmp_path / "accord.json"
    state = {"specialists": ["specialist", "outside"]}
    state_path.write_text(json.dumps(state))
    result = {"exit_code": 0, "stdout": "accepted", "stderr": ""}
    monkeypatch.setattr(runner, "_invoke_script", lambda *_: result)

    with pytest.raises(ValueError, match="--required-knowledge and --objective-clauses"):
        runner._run_accord(script, reply, "", tmp_path, delegates)
    with pytest.raises(ValueError, match="Complete ACCORD verification"):
        runner._run_accord(script, ["lock"], "", tmp_path)
    with pytest.raises(ValueError, match="Set --verification-owners"):
        runner._run_accord(script, reply + criteria, "", tmp_path, delegates)
    with pytest.raises(ValueError, match="cover every exact"):
        runner._run_accord(script, reply + criteria + ['--verification-owners={"Other":"specialist"}'], "", tmp_path, delegates)
    with pytest.raises(ValueError, match="configured delegates"):
        runner._run_accord(script, reply + criteria + [plan_arg.replace("specialist", "outside")], "", tmp_path, delegates)
    assert runner._run_accord(script, reply + criteria + [plan_arg], "", tmp_path, delegates) == result

    state_path.write_text(json.dumps({
        **state,
        "required_knowledge": ["A live observation"],
        "objective_clauses": ["Verify the observation"],
        "verification_owners": plan,
    }))
    assert runner._run_accord(script, reply, "", tmp_path, delegates) == result
    assert runner._run_accord(script, ["verify", "--responses=[]"], "", tmp_path, delegates) == result
    with pytest.raises(ValueError, match="verification owners are fixed"):
        runner._run_accord(script, reply + [plan_arg.replace("specialist", "other")], "", tmp_path, delegates)
    with pytest.raises(ValueError, match="verification criteria are fixed"):
        runner._run_accord(script, reply + ['--required-knowledge=["Different evidence"]'], "", tmp_path, delegates)


def test_accord_never_transfers_missing_or_overclaimed_coverage() -> None:
    plan = {
        "Deployment history": "argocd",
        "Pull request diff": "github",
        "Confirm revision": "argocd",
        "Confirm ingress diff": "github",
    }
    universe = ["Deployment history", "Pull request diff"]
    claims = {"argocd": universe, "github": ["Pull request diff"]}
    assert owned_holdings(universe, claims, plan) == (
        {"argocd": ["Deployment history"], "github": ["Pull request diff"]}, [],
    )
    assert owned_holdings(universe, {"argocd": universe}, plan) == (
        {"argocd": ["Deployment history"]}, ["Pull request diff"],
    )

    checks = [
        {"agent": "argocd", "criterion": "check A", "covers": ["Confirm revision", "Confirm ingress diff"]},
        {"agent": "github", "criterion": "check B", "covers": ["Confirm ingress diff from source"]},
        {"agent": "github", "criterion": "", "covers": ["Confirm ingress diff"]},
        {"agent": "github", "criterion": "check C", "covers": ["Confirm ingress diff"]},
    ]
    assert eligible_checks(checks, plan) == [
        {**checks[0], "covers": ["Confirm revision"]},
        checks[3],
    ]


@pytest.mark.asyncio
async def test_runner_is_limited_to_opted_in_conversations(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    script = "concord_receiver.py"
    (tmp_path / script).write_text("print('receiver stdout')")
    monkeypatch.setattr(runner, "_SCRIPT_DIR", tmp_path)
    monkeypatch.setattr(runner.tempfile, "gettempdir", lambda: str(tmp_path))
    binding = dict(agent_id="specialist", owner="operator", session_id="conversation", delegated=True)
    assert runner.create_protocol_runner(root_agent_id="primary", **binding) is None
    monkeypatch.setenv("COGNITION_PROTOCOL_RUNNER_AGENT_IDS", "primary")
    assert runner.create_protocol_runner(root_agent_id="secondary", **binding) is None
    tool = runner.create_protocol_runner(root_agent_id="primary", **binding)
    assert tool is not None
    allowed = await tool.ainvoke({"skill": "concord-receiver", "script": script, "args": ["task"]})
    blocked = await tool.ainvoke({"skill": "concord-receiver", "script": "../" + script, "args": ["task"]})
    assert allowed == {"exit_code": 0, "stdout": "receiver stdout\n", "stderr": ""}
    assert blocked["exit_code"] == 2
