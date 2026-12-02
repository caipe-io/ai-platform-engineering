import json
from pathlib import Path

import pytest

from dynamic_agents.services import cognition_protocol_runner as runner


@pytest.mark.parametrize(
    "skill,args",
    [
        ("accord-initiator", ["verify", "--responses", "/tmp/private"]),
        ("accord-initiator", ["handle", "--required-knowledge", "[]"]),
        ("accord-initiator", ["handle", "--objective-clauses", '[{"criterion": "example"}]']),
        ("accord-initiator", ["handle", "--objective-clauses", '[" "]']),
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
    result = {"exit_code": 0, "stdout": "accepted", "stderr": ""}
    monkeypatch.setattr(runner, "_invoke_script", lambda *_: result)

    with pytest.raises(ValueError, match="--required-knowledge and --objective-clauses"):
        runner._run_accord(script, reply, "", tmp_path)
    with pytest.raises(ValueError, match="Complete ACCORD verification"):
        runner._run_accord(script, ["lock"], "", tmp_path)
    assert runner._run_accord(script, reply + criteria, "", tmp_path) == result

    (tmp_path / "accord.json").write_text(
        json.dumps({"required_knowledge": ["A live observation"], "objective_clauses": ["Verify the observation"]})
    )
    assert runner._run_accord(script, reply, "", tmp_path) == result
    with pytest.raises(ValueError, match="--required-knowledge and --objective-clauses"):
        runner._run_accord(script, ["verify", "--responses=[]"], "", tmp_path)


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
