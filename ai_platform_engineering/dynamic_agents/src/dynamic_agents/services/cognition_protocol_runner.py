"""Run the installed ACCORD and CONCORD CLIs from opted-in agent sessions."""

import asyncio
import fcntl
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

from dynamic_agents.services.concord_relay import ScriptResult, run_managed_concord

_SCRIPT_DIR = Path("/opt/caipe/cognition-protocols")
_MAX_PAYLOAD_BYTES = 64 * 1024
_TIMEOUT_SECONDS = 10
_SCRIPT_SLOTS = asyncio.Semaphore(4)
_AGENT_ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
_RECEIVE = {"receive": (), "tick": (), "report": ()}
_COMMANDS: dict[str, dict[str, tuple[str, ...]]] = {
    "accord-initiator": {
        "init": ("specialists", "key-terms", "action-tool", "task"),
        "roster": ("responses",),
        "frame": ("responses", "current-frame"),
        "glossary": ("responses", "key-terms"),
        "verify": ("responses", "required-knowledge", "objective-clauses", "verification-owners"),
        "handle": ("agent", "reply", "required-knowledge", "objective-clauses", "verification-owners"),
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
_ACCORD_REQUIREMENTS = ("required-knowledge", "objective-clauses")
_ACCORD_OWNERS = "verification-owners"
_ACCORD_JSON = {"responses", "current-frame", *_ACCORD_REQUIREMENTS, _ACCORD_OWNERS}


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
            if flag in _ACCORD_REQUIREMENTS and not _has_accord_requirements(parsed):
                raise ValueError(f"{option} requires a nonempty JSON array of nonblank strings")
            if flag == _ACCORD_OWNERS and not _has_accord_owners(parsed):
                raise ValueError(f"{option} requires a JSON object mapping exact criteria to specialist IDs")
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


def _has_accord_requirements(items: object) -> bool:
    return isinstance(items, list) and bool(items) and all(isinstance(item, str) and item.strip() for item in items)


def _has_accord_owners(value: object) -> bool:
    return isinstance(value, dict) and bool(value) and all(
        key.strip() and isinstance(owner, str) and _AGENT_ID.fullmatch(owner) for key, owner in value.items()
    )


def _run_accord(
    path: Path, argv: list[str], stdin: str, directory: Path, delegates: frozenset[str] = frozenset(),
) -> ScriptResult:
    state_path = directory / "accord.json"
    with (directory / "accord-runner.lock").open("a") as lock:
        # Protect the coverage check and the CLI call as one operation. In
        # particular, a concurrent init must not reset state between them.
        fcntl.flock(lock, fcntl.LOCK_EX)
        command, *options = argv
        cli_globals = ["--state", str(state_path)]
        if command == "init" or options == ["--help"]:
            return _invoke_script(path, cli_globals, argv, stdin, directory)
        state = json.loads(state_path.read_text()) if state_path.is_file() else {}
        if command == "lock" and not state.get("locked_contract"):
            raise ValueError("Complete ACCORD verification before locking the intent contract")
        owners = state.get("verification_owners")
        if command in {"handle", "verify"}:
            flags = dict(option.split("=", 1) for option in options)
            criteria = {}
            for name in _ACCORD_REQUIREMENTS:
                saved = state.get(name.replace("-", "_"))
                value = flags.get(f"--{name}")
                criteria[name] = json.loads(stdin if value == "-" else value) if value is not None else saved
                if owners and saved != criteria[name]:
                    raise ValueError("ACCORD verification criteria are fixed for this run. Start a new run to change them.")
            missing = [f"--{name}" for name, items in criteria.items() if not _has_accord_requirements(items)]
            if missing:
                raise ValueError(
                    f"Set {' and '.join(missing)} to nonempty JSON arrays of strings before recording ACCORD replies. "
                    "Use the same text in specialist holdings and check coverage."
                )
            supplied_owners = flags.pop(f"--{_ACCORD_OWNERS}", None)
            if supplied_owners is not None:
                proposed = json.loads(stdin if supplied_owners == "-" else supplied_owners)
                if owners and owners != proposed:
                    raise ValueError("ACCORD verification owners are fixed for this run. Start a new run to change them.")
                owners = proposed
            if not owners:
                raise ValueError("Set --verification-owners before recording ACCORD replies.")
            if owners.keys() != set().union(*criteria.values()):
                raise ValueError("--verification-owners must cover every exact knowledge requirement and objective clause.")
            specialists = set(state.get("specialists", [])) & delegates
            if not set(owners.values()) <= specialists:
                raise ValueError("--verification-owners must name configured delegates in this ACCORD run.")
            if command == "handle" and flags.get("--agent", "").strip() not in specialists:
                raise ValueError("--agent must name a configured delegate in this ACCORD run.")
            if command == "verify":
                # The direct verifier requires CLI criteria even if handle already saved them.
                flags.update({f"--{name}": json.dumps(items) for name, items in criteria.items()})
            argv = [command, *(f"{flag}={value}" for flag, value in flags.items())]
        if owners:
            cli_globals = [str(path), json.dumps(owners), *cli_globals]
            path = Path(__file__).with_name("accord_verification.py")
        return _invoke_script(path, cli_globals, argv, stdin, directory)


def _invoke_script(path: Path, globals_: list[str], argv: list[str], stdin: str, directory: Path) -> ScriptResult:
    result = subprocess.run(
        [sys.executable, "-I", "-B", "-S", str(path), *globals_, *argv],
        cwd=directory,
        input=stdin,
        encoding="utf-8",
        errors="replace",
        capture_output=True,
        env={"LC_ALL": "C.UTF-8", "ACCORD_EMBEDDING": "off"},
        timeout=_TIMEOUT_SECONDS,
        check=False,
    )
    if len(result.stdout.encode()) + len(result.stderr.encode()) > _MAX_PAYLOAD_BYTES:
        raise ValueError("Protocol output exceeds 64 KiB")
    return {"exit_code": result.returncode, "stdout": result.stdout, "stderr": result.stderr}


def create_protocol_runner(
    *,
    root_agent_id: str,
    agent_id: str,
    owner: str,
    session_id: str,
    delegated: bool,
    delegate_ids: frozenset[str] = frozenset(),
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
    registered = frozenset(candidate for candidate in delegate_ids if _AGENT_ID.fullmatch(candidate))

    def concord_cli(
        actor: str, argv: list[str], stdin: str, participants: tuple[str, ...], directory: Path
    ) -> ScriptResult:
        main = actor == root_agent_id
        path = _SCRIPT_DIR / ("concord_initiator.py" if main else "concord_receiver.py")
        globals_ = ["--me", actor, "--state-dir", str(directory)]
        if main and participants:
            globals_.extend(["--relay", ",".join(participants)])
        return _invoke_script(path, globals_, argv, stdin, directory)

    @tool(args_schema=ProtocolScriptInput)
    async def run_skill_script(
        skill: str,
        script: str,
        args: list[str],
        stdin: str = "",
        relay: str = "",
    ) -> ScriptResult:
        """Run an approved protocol script. Pass the CLI subcommand first in args.

        Use an installed skill name and its script basename. The runner supplies
        the agent ID and state directory. In a new CONCORD run, the initiator
        starts with the IDs of configured specialists in --participants. CAIPE
        relays XML automatically. Delegate each specialist to call task and
        submit its own answer JSON in stdin, then use report to check the result.
        Keep delegating pending specialist tasks until report says DONE. Use tick
        only when WAKE is due. For ACCORD, supply nonempty JSON string arrays
        in --required-knowledge and --objective-clauses on the first handle
        call. Also supply --verification-owners as a JSON object mapping
        every exact requirement and clause to one configured specialist ID
        with access to that evidence. Reuse the saved criteria and owners on
        subsequent calls. Report uncovered requirements and unverifiable
        clauses, and preserve fully qualified references in assignments.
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

        def execute() -> ScriptResult:
            if skill == "accord-initiator":
                return _run_accord(path, argv, stdin, state_dir, registered)
            result = run_managed_concord(
                state_dir,
                root=root_agent_id,
                actor=agent_id,
                delegates=registered,
                argv=argv,
                stdin=stdin,
                relay=relay,
                invoke=concord_cli,
            )
            if result is not None:
                return result
            spokes = tuple(name.strip() for name in relay.split(",")) if relay else ()
            return concord_cli(agent_id, argv, stdin, spokes, state_dir)

        try:
            async with _SCRIPT_SLOTS:
                return await asyncio.to_thread(execute)
        except ValueError as exc:
            return {"exit_code": 2, "stdout": "", "stderr": str(exc)}
        except subprocess.TimeoutExpired, OSError:
            return {"exit_code": 1, "stdout": "", "stderr": "Protocol script could not finish"}

    run_skill_script.description += f" Current agent ID: {agent_id}. Installed skills: {', '.join(skills)}."
    return run_skill_script
