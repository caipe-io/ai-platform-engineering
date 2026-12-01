"""Run the installed ACCORD and CONCORD CLIs from opted-in agent sessions."""

import asyncio
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

from langchain_core.tools import BaseTool, tool
from pydantic import BaseModel, Field

_SCRIPT_DIR = Path("/opt/caipe/cognition-protocols")
_MAX_PAYLOAD_BYTES = 64 * 1024
_TIMEOUT_SECONDS = 10
_SCRIPT_SLOTS = asyncio.Semaphore(4)
_AGENT_ID = re.compile(r"[A-Za-z0-9_-]{1,80}")
_RECEIVE = {"receive": (), "tick": (), "report": ()}
_COMMANDS: dict[str, dict[str, tuple[str, ...]]] = {
    "accord-initiator": {
        "init": ("specialists", "key-terms", "action-tool", "task"),
        "roster": ("responses",),
        "frame": ("responses", "current-frame"),
        "glossary": ("responses", "key-terms"),
        "verify": ("responses", "required-knowledge", "objective-clauses"),
        "handle": ("agent", "reply", "required-knowledge", "objective-clauses"),
        "execution-message": ("agent", "assignment-file"),
        "lock": (),
        "status": (),
    },
    "concord-initiator": {
        **_RECEIVE,
        "start": (
            "participants",
            "context",
            "x-reject",
            "x-ideal",
            "option",
            "format",
            "schema",
            "satisfaction-threshold",
            "timeout",
            "retries",
            "budget",
        ),
        "forward": ("from",),
    },
    "concord-receiver": {**_RECEIVE, "answer": (), "task": (), "status": ()},
}
_ACCORD_JSON = {"responses", "current-frame", "required-knowledge", "objective-clauses"}


class ProtocolScriptInput(BaseModel):
    skill: str = Field(description="Installed ACCORD or CONCORD skill name.")
    script: str = Field(description="Exact script basename, such as accord_initiator.py.")
    args: list[str] = Field(description="CLI subcommand followed by its options.")
    stdin: str = Field(default="", description="Raw reply, answer JSON, or assignment text.")
    relay: str = Field(default="", description="Comma-separated CONCORD spokes for a star.")


def _validate_args(skill: str, args: list[str], stdin: str) -> list[str]:
    """Check the CLI shape and disallow options that open caller-provided paths."""
    if not args or args[0] not in _COMMANDS[skill]:
        raise ValueError(f"Choose one of: {', '.join(_COMMANDS[skill])}")
    command, *options = args
    if options == ["--help"]:
        return args

    allowed = _COMMANDS[skill][command]
    argv = [command]
    stdin_consumers = 0
    while options:
        option, equals, value = options.pop(0).partition("=")
        flag = option.removeprefix("--")
        if not option.startswith("--") or flag not in allowed:
            raise ValueError(f"Unsupported argument for {command}")
        if not equals:
            if not options:
                raise ValueError(f"{option} requires a value")
            value = options.pop(0)
        if skill == "accord-initiator" and flag in _ACCORD_JSON:
            data = stdin if value == "-" else value
            try:
                parsed = json.loads(data)
            except (ValueError, RecursionError) as exc:
                raise ValueError(f"{option} requires JSON, or '-' with JSON in stdin") from exc
            if not isinstance(parsed, (dict, list)):
                raise ValueError(f"{option} requires a JSON object or list")
            # Canonicalize inline data so the CLI never treats it as a path.
            if value != "-":
                value = json.dumps(parsed)
            else:
                stdin_consumers += 1
        elif flag == "assignment-file":
            if value != "-" or not stdin:
                raise ValueError("Use --assignment-file - and give assignment text in stdin")
            stdin_consumers += 1
        elif value.startswith("@") and skill.startswith("concord"):
            # CONCORD accepts @file and escapes a literal leading @ as @@.
            value = "@" + value
        argv.append(f"{option}={value}")
    if stdin_consumers > 1:
        raise ValueError("Only one argument can read from stdin")
    return argv


def _valid_agent_list(agents: str) -> bool:
    return all(_AGENT_ID.fullmatch(agent.strip()) for agent in agents.split(","))


def create_protocol_runner(
    *,
    root_agent_id: str,
    agent_id: str,
    owner: str,
    session_id: str,
    delegated: bool,
) -> BaseTool | None:
    """Grant a conversation-scoped tool only to the configured root and its delegates."""
    allowed = os.getenv("COGNITION_PROTOCOL_RUNNER_AGENT_IDS", "").split(",")
    if root_agent_id not in map(str.strip, allowed) or not owner or not session_id or not _AGENT_ID.fullmatch(agent_id):
        return None
    skills = ("concord-receiver",) if delegated else ("accord-initiator", "concord-initiator")
    paths = {skill: _SCRIPT_DIR / f"{skill.replace('-', '_')}.py" for skill in skills}
    if not all(path.is_file() for path in paths.values()):
        return None
    scope = hashlib.sha256(json.dumps([owner, session_id, root_agent_id]).encode()).hexdigest()

    @tool(args_schema=ProtocolScriptInput)
    async def run_skill_script(
        skill: str,
        script: str,
        args: list[str],
        stdin: str = "",
        relay: str = "",
    ) -> dict[str, int | str]:
        """Run an approved protocol script. Pass the CLI subcommand first in args.

        Use an installed skill name and its script basename. The runner supplies
        the current agent ID and state directory. Pass messages, answers and
        assignments in stdin when the CLI reads standard input. For a CONCORD
        star, pass the comma-separated spokes in relay on each initiator call.
        Use tick for timers, and preserve messages exactly when handing them off.
        """
        path = paths.get(skill)
        if path is None or script != path.name:
            return {"exit_code": 2, "stdout": "", "stderr": f"Allowed skills: {', '.join(skills)}"}
        if len(args) > 80 or sum(len(value.encode()) for value in [*args, stdin, relay]) > _MAX_PAYLOAD_BYTES:
            return {"exit_code": 2, "stdout": "", "stderr": "Protocol arguments exceed 64 KiB"}
        try:
            if relay and (skill != "concord-initiator" or not _valid_agent_list(relay)):
                raise ValueError("relay requires comma-separated agent IDs for the CONCORD initiator")
            argv = _validate_args(skill, args, stdin)
        except ValueError as exc:
            return {"exit_code": 2, "stdout": "", "stderr": str(exc)}

        state_dir = Path(tempfile.gettempdir()) / "caipe-protocols" / scope
        state_dir.parent.mkdir(mode=0o700, exist_ok=True)
        state_dir.mkdir(mode=0o700, exist_ok=True)
        if skill == "accord-initiator":
            globals_ = ["--state", str(state_dir / "accord.json")]
        else:
            globals_ = ["--me", agent_id, "--state-dir", str(state_dir)]
            if relay:
                globals_.extend(["--relay", relay])
        command = [sys.executable, "-I", "-B", "-S", str(path), *globals_, *argv]
        try:
            async with _SCRIPT_SLOTS:
                result = await asyncio.to_thread(
                    subprocess.run,
                    command,
                    cwd=state_dir,
                    input=stdin,
                    encoding="utf-8",
                    errors="replace",
                    capture_output=True,
                    env={"LC_ALL": "C.UTF-8", "ACCORD_EMBEDDING": "off"},
                    timeout=_TIMEOUT_SECONDS,
                    check=False,
                )
        except subprocess.TimeoutExpired, OSError, ValueError:
            return {"exit_code": 1, "stdout": "", "stderr": "Protocol script could not finish"}
        if len(result.stdout.encode()) + len(result.stderr.encode()) > _MAX_PAYLOAD_BYTES:
            return {"exit_code": 1, "stdout": "", "stderr": "Protocol output exceeds 64 KiB"}
        return {"exit_code": result.returncode, "stdout": result.stdout, "stderr": result.stderr}

    run_skill_script.description += f" Current agent ID: {agent_id}. Installed skills: {', '.join(skills)}."
    return run_skill_script
