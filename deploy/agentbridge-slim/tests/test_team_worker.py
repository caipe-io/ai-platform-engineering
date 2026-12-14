import asyncio
import json
import sys
from pathlib import Path

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

import team_worker
from identity import did_for_key, generate_key
from team_worker import ActorResult, Member, TeamRequest, run_team

FAKE = Path(__file__).with_name("fake_agentbridge.py")
GROUP = "0123456789abcdef0123456789abcdef"


def example_did(digit: str) -> str:
    """Placeholder Ed25519 did:key: valid format, not a real identity."""
    return "did:key:z6Mk" + digit * 44


DID = example_did("1")
OTHER_DID = example_did("2")


class FakeToken:
    def __init__(self, path: Path) -> None:
        self.path = path

    async def ensure(self) -> Path:
        self.path.write_text("header.payload.signature")
        return self.path


@pytest.fixture
async def node(tmp_path, monkeypatch):
    """A reachable stand-in for the shared SLIM node, a fake AgentBridge, keys and a fake actor."""
    server = await asyncio.start_server(lambda _r, w: w.close(), "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    log = tmp_path / "agentbridge.log"
    log.touch()
    keys = tmp_path / "keys"
    keys.mkdir()
    (keys / "coordinator.key").write_text(generate_key())
    ca = tmp_path / "ca.pem"
    ca.write_text("example CA")

    def install_bridge(reported_did: str = "", sandbox_modes: dict[str, str] | None = None) -> None:
        wrapper = tmp_path / "agentbridge"
        wrapper.write_text(f"#!/bin/sh\nFAKE_AGENTBRIDGE_LOG='{log}' FAKE_AGENTBRIDGE_DID='{reported_did}' "
                           f"FAKE_SANDBOX_MODES='{json.dumps(sandbox_modes or {})}' "
                           f"exec '{sys.executable}' '{FAKE}' \"$@\"\n")
        wrapper.chmod(0o755)
        monkeypatch.setattr(team_worker, "BRIDGE", str(wrapper))

    async def fake_actor(member: Member, source: str, contributions: dict[str, str]) -> ActorResult:
        return ActorResult(result=f"{member.role}: {len(contributions)} inputs", actor=f"team-{member.actor_key}",
                           uid="00000000-0000-4000-8000-000000000001", created=False)

    install_bridge()
    monkeypatch.setattr(team_worker, "actor", fake_actor)
    monkeypatch.setattr(team_worker, "_node_token", FakeToken(tmp_path / "node.jwt"))
    monkeypatch.setenv("SLIM_ENDPOINT", f"127.0.0.1:{port}")
    monkeypatch.setenv("SLIM_TLS_CA", str(ca))
    monkeypatch.setenv("CAIPE_SLIM_TEAM_KEYS_DIR", str(keys))
    yield {"keys": keys, "log": log, "install_bridge": install_bridge, "server": server}
    server.close()
    await server.wait_closed()


def teammate(keys: Path, role: str, index: int, with_key: bool = True) -> dict[str, str]:
    agent_id = f"a2a-remote-{role}"
    key = generate_key()
    if with_key:
        (keys / f"{agent_id}.key").write_text(key)
    return {"role": role, "actor_key": f"{index:032x}", "agent_id": agent_id, "did": did_for_key(key)}


def sandbox_teammate(role: str, index: int, tool: str = "claude-code") -> dict:
    """A teammate played by an operator-run sandbox: its key never reaches the worker."""
    return {"role": role, "actor_key": f"{index:032x}", "agent_id": f"a2a-remote-{role}",
            "did": did_for_key(generate_key()), "sandbox": {"tool": tool, "listener": f"example-{role}"}}


def calls(log: Path) -> list[dict]:
    return [json.loads(line) for line in log.read_text().splitlines()]


async def run(roster: list[dict[str, str]], discussion: bool = False) -> tuple[dict, list[dict]]:
    events: list[dict] = []
    task = TeamRequest(group=GROUP, text="Review the release plan.", roster=roster, discussion=discussion)
    result = await run_team(task, events.append)
    return result, events


async def test_runs_on_the_shared_node_with_stable_member_keys(node) -> None:
    roster = [teammate(node["keys"], "summarizer", 1), teammate(node["keys"], "reviewer", 2)]
    result, events = await run(roster)
    assert result["refused"] == []
    assert result["identities"] == [{"role": "summarizer", "did": roster[0]["did"]},
                                    {"role": "reviewer", "did": roster[1]["did"]}]
    assert result["deliveries"] == 1
    assert {"type": "handoff", "role": "summarizer", "recipient": "reviewer"} in events

    logged = calls(node["log"])
    coordinator_did = did_for_key((node["keys"] / "coordinator.key").read_text())
    allowed = {coordinator_did, roster[0]["did"], roster[1]["did"]}
    for call in logged:
        env = call["env"]
        assert env["POLIS_AUTH"] == "did" and env["POLIS_HUMAN_SEED"] is None
        assert env["SLIM_ENDPOINT"].startswith("127.0.0.1:")
        assert env["SLIM_TLS_CA"] and env["SLIM_AUTH_TOKEN_FILE"]
        # Keys go through the environment only.
        assert env["POLIS_AGENT_KEY"] not in " ".join(call["argv"])
        if call["argv"][1] == "a2a-collaborate":
            assert set(env["SLIM_MEMBER_DIDS"].split(",")) == allowed
    assert not any(call["argv"][1] == "start-node" for call in logged)


@pytest.mark.parametrize("problem", ["missing key", "different key"])
async def test_refuses_a_teammate_whose_key_does_not_match_its_bound_did(node, problem) -> None:
    summarizer = teammate(node["keys"], "summarizer", 1)
    reviewer = teammate(node["keys"], "reviewer", 2, with_key=problem != "missing key")
    if problem == "different key":
        (node["keys"] / "a2a-remote-reviewer.key").write_text(generate_key())
    result, events = await run([summarizer, reviewer])
    assert events[0] == {"type": "refused", "role": "reviewer", "reason": "DENY_NO_IDENTITY"}
    assert result["refused"] == [{"role": "reviewer", "reason": "DENY_NO_IDENTITY"}]
    assert list(result["contributions"]) == ["summarizer"]
    member_dids = {did for call in calls(node["log"]) for did in (call["env"]["SLIM_MEMBER_DIDS"] or "").split(",")}
    assert reviewer["did"] not in member_dids


async def test_fails_the_turn_when_every_teammate_is_refused(node) -> None:
    with pytest.raises(HTTPException):
        await run([teammate(node["keys"], "summarizer", 1, with_key=False)])
    assert calls(node["log"]) == []


async def test_fails_when_agentbridge_presents_a_different_identity(node) -> None:
    node["install_bridge"](reported_did=DID)
    with pytest.raises(HTTPException):
        await run([teammate(node["keys"], "summarizer", 1)])


async def test_fails_fast_when_the_node_is_unreachable(node) -> None:
    node["server"].close()
    await node["server"].wait_closed()
    with pytest.raises(HTTPException):
        await run([teammate(node["keys"], "summarizer", 1)])


async def test_fails_without_a_coordinator_key(node) -> None:
    (node["keys"] / "coordinator.key").unlink()
    with pytest.raises(HTTPException):
        await run([teammate(node["keys"], "summarizer", 1)])


@pytest.mark.parametrize("endpoint", ["http://slim.example.test:46357", "slim.example.test", ""])
def test_requires_an_https_endpoint_with_a_port(monkeypatch, endpoint) -> None:
    monkeypatch.setenv("SLIM_ENDPOINT", endpoint)
    monkeypatch.setenv("SLIM_TLS_CA", "/etc/slim/ca.pem")
    with pytest.raises(RuntimeError):
        team_worker.node_address()


@pytest.mark.parametrize("roster", [
    [{"role": "risk", "actor_key": "0" * 32}],
    [{"role": "risk", "actor_key": "1" * 32, "agent_id": "a2a-remote-a", "did": DID},
     {"role": "actions", "actor_key": "2" * 32, "agent_id": "a2a-remote-b", "did": DID}],
    [{"role": "risk", "actor_key": "1" * 32, "agent_id": "a2a-remote-a", "did": DID},
     {"role": "actions", "actor_key": "2" * 32, "agent_id": "a2a-remote-a", "did": OTHER_DID}],
])
def test_rejects_v1_requests_and_shared_identities(roster) -> None:
    response = TestClient(team_worker.app).post("/team", json={"group": GROUP, "text": "x", "roster": roster})
    assert response.status_code == 400


def discussion_team(keys: Path) -> list[dict[str, str]]:
    return [teammate(keys, "summarizer", 1), teammate(keys, "reviewer", 2),
            teammate(keys, "risk", 3), teammate(keys, "editor", 4)]


async def test_analysts_reply_to_each_other_before_the_editor(node) -> None:
    result, events = await run(discussion_team(node["keys"]), discussion=True)
    # Summarizer -> 2 analysts, analysts -> each other, 3 notes -> editor.
    assert result["deliveries"] == 7
    assert set(result["replies"]) == {"reviewer", "risk"}
    # The reply sees the peer's note and the summary.
    assert result["replies"]["reviewer"] == "reviewer: 2 inputs"
    assert {"type": "handoff", "role": "risk", "recipient": "reviewer", "round": 2} in events
    assert {"type": "started", "role": "risk", "round": 2} in events
    assert not any(event.get("recipient") == event["role"] for event in events)
    assert len(events) + 1 <= team_worker.MAX_FRAMES


async def test_skips_the_reply_round_without_enough_time(node, monkeypatch) -> None:
    monkeypatch.setattr(team_worker, "REPLY_ROUND_MIN_SECONDS", 10_000)
    result, events = await run(discussion_team(node["keys"]), discussion=True)
    assert result["replies"] == {}
    assert result["deliveries"] == 5
    assert not any(event.get("round") for event in events)


async def test_runs_no_reply_round_unless_asked(node) -> None:
    result, _ = await run(discussion_team(node["keys"]))
    assert result["replies"] == {}


async def test_delegates_a_sandbox_role_as_the_coordinator_and_relays_its_notes(node) -> None:
    risk = sandbox_teammate("risk", 2)
    roster = [teammate(node["keys"], "summarizer", 1), risk, teammate(node["keys"], "editor", 3)]
    result, events = await run(roster)
    # The sandbox gets the summary inside its task; the editor gets both notes, risk's relayed.
    assert result["contributions"]["risk"] == "risk sandbox: 1 notes"
    assert result["contributions"]["editor"] == "editor: 2 inputs"
    assert {"role": "risk", "runtime": "sandbox"} in result["actors"]
    assert {"role": "risk", "did": risk["did"]} in result["identities"]
    assert result["refused"] == [] and result["deliveries"] == 3
    assert {"type": "finished", "role": "risk", "output": "risk sandbox: 1 notes"} in events

    coordinator_did = did_for_key((node["keys"] / "coordinator.key").read_text())
    delegated = [call for call in calls(node["log"]) if call["argv"][0] == "delegate"]
    assert len(delegated) == 1
    assert delegated[0]["env"]["POLIS_AGENT_ID"] == f"coordinator-{GROUP}"
    assert did_for_key(delegated[0]["env"]["POLIS_AGENT_KEY"]) == coordinator_did
    # Only the bound sandbox DID may answer this delegation, and it never joins the group.
    assert delegated[0]["env"]["SLIM_MEMBER_DIDS"] == risk["did"]
    for call in calls(node["log"]):
        if call["argv"][1] == "a2a-collaborate":
            assert risk["did"] not in call["env"]["SLIM_MEMBER_DIDS"]


@pytest.mark.parametrize(("mode", "reason"), [
    ("fail", "SANDBOX_FAILED"), ("empty", "SANDBOX_NO_ANSWER"), ("slow", "SANDBOX_TIMED_OUT"),
])
async def test_a_failing_sandbox_sits_out_and_the_turn_continues(node, monkeypatch, mode, reason) -> None:
    monkeypatch.setattr(team_worker, "SANDBOX_TASK_SECONDS", 3)
    node["install_bridge"](sandbox_modes={"risk": mode})
    roster = [teammate(node["keys"], "summarizer", 1), sandbox_teammate("risk", 2),
              teammate(node["keys"], "reviewer", 3), teammate(node["keys"], "editor", 4)]
    result, events = await run(roster)
    assert result["refused"] == [{"role": "risk", "reason": reason}]
    assert events.index({"type": "refused", "role": "risk", "reason": reason}) > events.index(
        {"type": "started", "role": "risk"})
    assert set(result["contributions"]) == {"summarizer", "reviewer", "editor"}
    assert result["contributions"]["editor"] == "editor: 2 inputs"
    assert all(entry["role"] != "risk" for entry in result["actors"] + result["identities"])


async def test_a_sandbox_editor_failure_still_returns_the_other_notes(node) -> None:
    node["install_bridge"](sandbox_modes={"editor": "fail"})
    roster = [teammate(node["keys"], "summarizer", 1), teammate(node["keys"], "risk", 2),
              sandbox_teammate("editor", 3, tool="codex")]
    result, _ = await run(roster)
    assert result["refused"] == [{"role": "editor", "reason": "SANDBOX_FAILED"}]
    assert set(result["contributions"]) == {"summarizer", "risk"}


async def test_sandbox_analysts_take_part_in_the_reply_round(node) -> None:
    roster = [teammate(node["keys"], "summarizer", 1), sandbox_teammate("reviewer", 2),
              sandbox_teammate("risk", 3, tool="codex"), teammate(node["keys"], "editor", 4)]
    result, events = await run(roster, discussion=True)
    # Round 2 tasks carry the peer's note and the summary.
    assert result["replies"] == {"reviewer": "reviewer sandbox: 2 notes", "risk": "risk sandbox: 2 notes"}
    assert result["deliveries"] == 7
    assert {"type": "started", "role": "risk", "round": 2} in events
    delegated = [call for call in calls(node["log"]) if call["argv"][0] == "delegate"]
    assert len(delegated) == 4


async def test_runs_a_team_made_only_of_sandboxes(node) -> None:
    result, _ = await run([sandbox_teammate("summarizer", 1), sandbox_teammate("editor", 2)])
    assert result["contributions"] == {"summarizer": "summarizer sandbox: 0 notes",
                                       "editor": "editor sandbox: 1 notes"}
    assert result["actors"] == [{"role": "summarizer", "runtime": "sandbox"}, {"role": "editor", "runtime": "sandbox"}]


async def test_fails_the_turn_when_every_sandbox_sits_out(node) -> None:
    node["install_bridge"](sandbox_modes={"risk": "fail"})
    with pytest.raises(HTTPException):
        await run([sandbox_teammate("risk", 1)])


def test_rejects_an_unknown_sandbox_tool() -> None:
    member = {"role": "risk", "actor_key": "1" * 32, "agent_id": "a2a-remote-a", "did": DID,
              "sandbox": {"tool": "shell", "listener": "example-risk"}}
    response = TestClient(team_worker.app).post("/team", json={"group": GROUP, "text": "x", "roster": [member]})
    assert response.status_code == 400
