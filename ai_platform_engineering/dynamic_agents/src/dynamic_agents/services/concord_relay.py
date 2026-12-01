"""Deliver messages from the pinned CONCORD CLIs inside one CAIPE conversation."""

import fcntl
import json
import os
import re
import tempfile
import time
from collections import deque
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import TypedDict
from xml.etree.ElementTree import ParseError, XMLPullParser


class ScriptResult(TypedDict):
    exit_code: int
    stdout: str
    stderr: str


Invoke = Callable[[str, list[str], str, tuple[str, ...], Path], ScriptResult]
_MESSAGE_SECTION = re.compile(r"--- (SEND|FORWARD) to: ([A-Za-z0-9_, -]+)")
_STATE_FILE = re.compile(r"concord-(?:state|script|relay)-[A-Za-z0-9_-]{1,64}\.json")
_MAX_DELIVERIES = 128
_RELAY_TIMEOUT = 20
_MAX_STATE_BYTES = 4 * 1024 * 1024


def _outbound(stdout: str) -> Iterator[tuple[tuple[str, ...], str]]:
    """Read the CLI's addressed XML blocks, preserving the generated payload."""
    lines = iter(stdout.splitlines(keepends=True))
    if next(lines, "").rstrip("\r\n") != "STATUS: SEND":
        return
    line = next(lines, "")
    # The pinned CLI may put a fixed protocol briefing before its sends.
    # Everything after the send sections can contain specialist-supplied text.
    if line.rstrip("\r\n") == "--- BRIEF":
        line = next((line for line in lines if line.startswith("--- ")), "")
    while line:
        header = _MESSAGE_SECTION.fullmatch(line.rstrip("\r\n"))
        if not header:
            return
        recipients = tuple(name.strip() for name in header[2].split(","))
        parser = XMLPullParser(events=("start", "end"))
        payload: list[str] = []
        depth = 0
        try:
            for body in lines:
                payload.append(body)
                parser.feed(body)
                for event, element in parser.read_events():
                    depth += 1 if event == "start" else -1
                    if depth == 0:
                        if not element.tag.startswith("concord-"):
                            raise ValueError("CONCORD emitted an unexpected outbound message")
                        parser.close()
                        yield recipients, "".join(payload).rstrip("\r\n")
                        break
                else:
                    continue
                break
            else:
                raise ValueError("CONCORD emitted an incomplete outbound message")
        except ParseError as exc:
            raise ValueError("CONCORD emitted invalid outbound XML") from exc
        line = next(lines, "")


def _deliver(
    *,
    result: ScriptResult,
    actor: str,
    root: str,
    members: tuple[str, ...],
    workspace: Path,
    invoke: Invoke,
) -> int:
    pending = deque((actor, recipients, payload) for recipients, payload in _outbound(result["stdout"]))
    delivered = 0
    deadline = time.monotonic() + _RELAY_TIMEOUT
    audience = {*members, root}

    def run(recipient: str, argv: list[str], text: str) -> ScriptResult:
        if time.monotonic() >= deadline:
            raise ValueError("CONCORD delivery exceeded its time budget")
        reply = invoke(recipient, argv, text, members, workspace)
        if reply["exit_code"] != 0:
            raise ValueError(f"CONCORD could not deliver a message for {recipient}")
        return reply

    while pending:
        origin, recipients, payload = pending.popleft()
        if not set(recipients).issubset(audience):
            raise ValueError("CONCORD tried to deliver outside its registered participants")
        if origin == root:
            routes = [(recipient, payload) for recipient in recipients]
        else:
            # The initiator CLI is the relay of the star. The forwarded block
            # goes to the other spokes before the initiator consumes the reply.
            forwarded = run(root, ["forward", f"--from={origin}"], payload)
            routes = [
                (recipient, message) for targets, message in _outbound(forwarded["stdout"]) for recipient in targets
            ]
            routes.append((root, payload))

        for recipient, message in routes:
            if recipient not in audience or delivered >= _MAX_DELIVERIES:
                raise ValueError("CONCORD delivery exceeded its authorized audience or message budget")
            delivered += 1
            reply = run(recipient, ["receive"], message)
            pending.extend((recipient, targets, outgoing) for targets, outgoing in _outbound(reply["stdout"]))
    return delivered


def run_managed_concord(
    directory: Path,
    *,
    root: str,
    actor: str,
    delegates: frozenset[str],
    argv: list[str],
    stdin: str,
    relay: str,
    invoke: Invoke,
) -> ScriptResult | None:
    """Use the local relay for new runs and keep manual calls for older sessions."""
    state = directory / "concord-transport.json"
    starting = actor == root and argv[0] == "start" and argv[1:] != ["--help"]
    with (directory / "concord-transport.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not starting and not state.is_file():
            return None
        snapshot = json.loads(state.read_text()) if state.is_file() else {"members": [], "files": {}}
        members = tuple(snapshot["members"])
        if starting:
            participant_flags = [option.split("=", 1)[1] for option in argv if option.startswith("--participants=")]
            members = (
                tuple(name.strip() for name in participant_flags[0].split(",")) if len(participant_flags) == 1 else ()
            )
            if (
                len(members) < 2
                or len(set(members)) != len(members)
                or root in members
                or not set(members).issubset(delegates)
            ):
                raise ValueError("CONCORD needs distinct, configured specialist agent IDs as participants")
        if (actor != root and actor not in members) or not set(members).issubset(delegates):
            raise ValueError("This agent is outside the CONCORD run")
        if relay and set(relay.split(",")) != set(members):
            raise ValueError("The relay must use the participants already registered for this run")
        if argv[0] in {"receive", "forward"}:
            raise ValueError(
                "The CAIPE relay delivers messages. Specialists use task and answer. The initiator uses report."
            )

        # Stage all CLI state together. A failed fan-out leaves the previous
        # snapshot intact, so a tool retry cannot pick up a half-delivered round.
        with tempfile.TemporaryDirectory(dir=directory) as staging:
            workspace = Path(staging)
            for name, content in snapshot["files"].items():
                if not _STATE_FILE.fullmatch(name):
                    raise ValueError("Invalid CONCORD snapshot file")
                (workspace / name).write_text(content)
            result = invoke(actor, argv, stdin, members, workspace)
            if starting and result["exit_code"] != 0:
                return result
            if result["exit_code"] == 0:
                count = _deliver(
                    result=result, actor=actor, root=root, members=members, workspace=workspace, invoke=invoke
                )
                body, separator, _ = result["stdout"].rpartition("\nNEXT: ")
                if separator:
                    result["stdout"] = (
                        f"{body}\nNEXT: CAIPE delivered {count} protocol message(s). "
                        "Specialists call task and submit their own answer JSON. "
                        "The initiator checks report and delegates any tasks still due. "
                        "Use tick only when WAKE is due.\n"
                    )

            files = {file.name: file.read_text() for file in workspace.iterdir() if _STATE_FILE.fullmatch(file.name)}
            encoded = json.dumps({"members": members, "files": files}).encode()
            if len(encoded) > _MAX_STATE_BYTES:
                raise ValueError("CONCORD state exceeded 4 MiB")
            staged = workspace / "snapshot.json"
            staged.write_bytes(encoded)
            os.replace(staged, state)
            result["stdout"] = result["stdout"].replace(staging, "<conversation state>")
            result["stderr"] = result["stderr"].replace(staging, "<conversation state>")
            return result
