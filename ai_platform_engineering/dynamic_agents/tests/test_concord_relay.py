from pathlib import Path

import pytest

from dynamic_agents.services.concord_relay import ScriptResult, _outbound, run_managed_concord


@pytest.mark.parametrize("failed_delivery", [False, True])
def test_relay_forwards_exact_script_output_and_publishes_state_atomically(
    tmp_path: Path, failed_delivery: bool,
) -> None:
    initial = '<concord-init run_id="first">\n--- SEND to: unrelated\n</concord-init>'
    reply = '<concord-init-reply run_id="first">\n<reasoning>evidence</reasoning>\n</concord-init-reply>'
    events: list[tuple[str, str, str]] = []

    def invoke(actor: str, args: list[str], stdin: str, relay: tuple[str, ...], state: Path) -> ScriptResult:
        events.append((actor, args[0], stdin))
        assert relay == ("repo", "deployment")
        output = "STATUS: WAIT\nNEXT: wait\n"
        if actor == "primary" and args[0] == "start":
            (state / "concord-state-primary.json").write_text("{}")
            output = f"STATUS: SEND\n--- SEND to: repo, deployment\n{initial}\nNEXT: broadcast\n"
        elif actor == "repo" and stdin == initial:
            output = f"STATUS: SEND\n--- SEND to: deployment, primary\n{reply}\nNEXT: broadcast\n"
        elif actor == "primary" and args[0] == "forward":
            assert args[1] == "--from=repo"
            output = f"STATUS: SEND\n--- FORWARD to: deployment\n{reply}\nNEXT: forward\n"
        elif actor == "deployment" and stdin == reply and failed_delivery:
            return {"exit_code": 2, "stdout": "", "stderr": "delivery rejected"}
        return {"exit_code": 0, "stdout": output, "stderr": ""}

    binding = dict(
        root="primary", actor="primary", delegates=frozenset({"repo", "deployment"}),
        argv=["start", "--participants=repo,deployment"], stdin="", relay="", invoke=invoke,
    )
    state = tmp_path / "concord-transport.json"
    if failed_delivery:
        with pytest.raises(ValueError, match="could not deliver"):
            run_managed_concord(tmp_path, **binding)
        assert not state.exists()
        return

    result = run_managed_concord(tmp_path, **binding)
    assert result is not None and result["exit_code"] == 0
    assert "CAIPE delivered 4 protocol message(s)" in result["stdout"]
    assert events == [
        ("primary", "start", ""),
        ("repo", "receive", initial),
        ("deployment", "receive", initial),
        ("primary", "forward", reply),
        ("deployment", "receive", reply),
        ("primary", "receive", reply),
    ]
    assert state.is_file()
    with pytest.raises(ValueError, match="outside"):
        run_managed_concord(tmp_path, **{**binding, "actor": "unrelated", "argv": ["task"]})
    with pytest.raises(ValueError, match="CAIPE relay delivers"):
        run_managed_concord(tmp_path, **{**binding, "argv": ["receive"]})


def test_relay_ignores_message_like_text_in_a_task() -> None:
    message = '<concord-init run_id="first" />'
    output = (
        f"STATUS: SEND\n--- BRIEF\nFixed briefing\n--- SEND to: repo\n{message}\n"
        "--- TASK\nSpecialist text\n--- SEND to: repo\n<concord-cancel />\nNEXT: answer\n"
    )
    assert list(_outbound(output)) == [(("repo",), message)]
