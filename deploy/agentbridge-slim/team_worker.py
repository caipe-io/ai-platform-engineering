"""CAIPE preview worker for one roster-scoped AgentBridge collaboration."""

import asyncio
import json
import logging
import os
import re
import secrets
import socket
import tempfile
from contextlib import asynccontextmanager
from pathlib import Path
from typing import AsyncIterator, Callable, Literal

import httpx
import uvicorn
from cryptography.fernet import Fernet
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError


BRIDGE = "/opt/slim/agentbridge"
CERTS = Path("/etc/slim-certs")
SERVICE_SOCKET = Path("/run/slim-team/team.sock")
ACTOR_BROKER_SOCKET = "/run/actors/actor.sock"
LOG = logging.getLogger("uvicorn.error")
MAX_BODY = 65_536
PROGRESS_MEDIA_TYPE = "application/x-ndjson"
app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
capacity = asyncio.Semaphore(2)
Role = Literal["summarizer", "reviewer", "risk", "actions", "evidence", "editor"]


class Member(BaseModel):
    model_config = ConfigDict(extra="forbid")
    role: Role
    actor_key: str = Field(pattern=r"^[a-f0-9]{32}$")


class ActorResult(BaseModel):
    model_config = ConfigDict(extra="forbid")
    result: str = Field(min_length=1, max_length=4000)
    actor: str
    uid: str
    created: bool


class TeamRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    group: str = Field(pattern=r"^[a-f0-9]{32}$")
    text: str = Field(min_length=1, max_length=4000)
    roster: list[Member] = Field(min_length=1, max_length=6)


def local_port() -> int:
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        return listener.getsockname()[1]


async def finish(process: asyncio.subprocess.Process) -> None:
    if process.returncode is None:
        process.terminate()
        try:
            await asyncio.wait_for(process.wait(), 2)
        except asyncio.TimeoutError:
            process.kill()
            await process.wait()


async def command(env: dict[str, str], member: str, *args: str) -> str:
    process = await asyncio.create_subprocess_exec(
        BRIDGE, "slim", *args, env={**env, "POLIS_AGENT_ID": member},
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        stdout, _ = await asyncio.wait_for(process.communicate(), 22)
        if process.returncode != 0:
            raise RuntimeError("AgentBridge command failed")
        return stdout.decode()
    finally:
        await finish(process)


@asynccontextmanager
async def slim_group(group: str, roles: list[Role]) -> AsyncIterator[tuple[dict[str, str], dict[str, str]]]:
    with tempfile.TemporaryDirectory(prefix="team-") as directory:
        (Path(directory) / "agentbridge-slim-mtls").symlink_to(CERTS, target_is_directory=True)
        members = {role: f"{role}-{group}" for role in ("coordinator", *roles)}
        port = local_port()
        env = {
            "PATH": "/usr/bin:/bin",
            "POLIS_AUTH": "did",
            "POLIS_HUMAN_SEED": secrets.token_hex(32),
            "AGENTBRIDGE_TMP_DIR": directory,
            "SLIM_ENDPOINT": f"127.0.0.1:{port}",
            "SLIM_TLS_CERT": str(CERTS / "client-avatar.crt"),
            "SLIM_TLS_KEY": str(CERTS / "client-avatar.key"),
        }
        identities = await asyncio.gather(*(command(env, member, "whoami") for member in members.values()))
        dids = set()
        for identity in identities:
            match = re.search(r"^\s*did:\s+(?:did:key:)?(z[a-zA-Z0-9]+)\s*$", identity, re.MULTILINE)
            if not match:
                raise RuntimeError("SLIM member identity unavailable")
            dids.add(f"did:key:{match[1]}")
        if len(dids) != len(members):
            raise RuntimeError("Expected a unique identity per approved member")
        env["SLIM_MEMBER_DIDS"] = ",".join(sorted(dids))

        node = await asyncio.create_subprocess_exec(
            BRIDGE, "slim", "start-node", env={**env, "POLIS_AGENT_ID": members["coordinator"]},
            stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            async with asyncio.timeout(8):
                while True:
                    if node.returncode is not None:
                        raise RuntimeError("SLIM node stopped before binding")
                    try:
                        _, writer = await asyncio.open_connection("127.0.0.1", port)
                    except OSError:
                        await asyncio.sleep(0.1)
                    else:
                        writer.close()
                        await writer.wait_closed()
                        break
        except TimeoutError as error:
            raise RuntimeError("SLIM node startup timed out") from error
        else:
            yield env, members
        finally:
            await finish(node)


async def actor(member: Member, source: str, contributions: dict[str, str]) -> ActorResult:
    transport = httpx.AsyncHTTPTransport(uds=ACTOR_BROKER_SOCKET)
    async with httpx.AsyncClient(transport=transport, timeout=58, trust_env=False) as client:
        async with client.stream("POST", "http://actor/invoke", json={
            **member.model_dump(), "source": source, "contributions": contributions,
        }) as response:
            response.raise_for_status()
            data = bytearray()
            async for chunk in response.aiter_bytes():
                data.extend(chunk)
                if len(data) > MAX_BODY:
                    raise RuntimeError("Actor result exceeds its bound")
    result = ActorResult.model_validate_json(data)
    if result.actor != f"team-{member.actor_key}":
        raise RuntimeError("Actor response did not match requested identity")
    return result


async def exchange(
    env: dict[str, str], members: dict[str, str], messages: dict[str, str], recipients: list[str],
) -> dict[str, dict[str, str]]:
    # Encrypt draft text before passing it to the CLI, whose arguments are
    # otherwise visible in the process list. Decode only verified deliveries.
    cipher = Fernet(Fernet.generate_key())
    tokens = {role: cipher.encrypt(text.encode()).decode() for role, text in messages.items()}

    async def connect(role: str) -> str:
        member = members[role]
        peers = ",".join(peer for peer in members.values() if peer != member)
        message = f"data-{role}:{tokens[role]}" if role in tokens else f"ready:{role}"
        return await command(env, member, "a2a-collaborate", "--agent-id", member,
                             "--peer-agent-ids", peers, "--message", message,
                             "--timeout-seconds", "5")

    channels = {role: asyncio.create_task(connect(role)) for role in members}
    try:
        outputs = await asyncio.gather(*(channels[role] for role in recipients))
    finally:
        for channel in channels.values():
            channel.cancel()
        await asyncio.gather(*channels.values(), return_exceptions=True)

    deliveries = {}
    for recipient, output in zip(recipients, outputs, strict=True):
        received = dict(re.findall(r"data-([a-z]+):([A-Za-z0-9_=-]+)", output.partition("received:\n")[2]))
        if any(not secrets.compare_digest(token, received.get(role, "")) for role, token in tokens.items()):
            raise RuntimeError("A teammate did not receive all SLIM inputs")
        deliveries[recipient] = {role: cipher.decrypt(received[role].encode()).decode() for role in tokens}
    return deliveries


async def read_task(request: Request) -> TeamRequest:
    raw = bytearray()
    async for chunk in request.stream():
        if len(raw) + len(chunk) > MAX_BODY:
            raise HTTPException(413, "Team task is too large")
        raw.extend(chunk)
    try:
        task = TeamRequest.model_validate_json(raw)
        roles = [member.role for member in task.roster]
        if (not task.text.strip() or len(set(roles)) != len(roles) or
                len({member.actor_key for member in task.roster}) != len(roles)):
            raise ValueError("blank task")
    except (ValidationError, ValueError):
        raise HTTPException(400, "Invalid team task") from None

    return task


async def run_team(task: TeamRequest, emit: Callable[[dict], None]) -> dict:
    roles = [member.role for member in task.roster]
    phase = "start"
    results: dict[str, ActorResult] = {}
    deliveries = 0
    source = task.text
    roster = {member.role: member for member in task.roster}

    async def run_actor(role: Role, inputs: dict[str, str]) -> ActorResult:
        emit({"type": "started", "role": role})
        result = await actor(roster[role], source, inputs)
        emit({"type": "finished", "role": role, "output": result.result})
        return result

    async def share(
        env: dict[str, str], members: dict[str, str], contributions: dict[str, str], recipients: list[str],
    ) -> dict[str, dict[str, str]]:
        nonlocal deliveries
        for recipient in recipients:
            for sender in contributions:
                emit({"type": "sending", "role": sender, "recipient": recipient})
        inputs = await exchange(env, members, contributions, recipients)
        for recipient, received in inputs.items():
            for sender in received:
                emit({"type": "handoff", "role": sender, "recipient": recipient})
                deliveries += 1
        return inputs

    try:
        async with asyncio.timeout(118), capacity, slim_group(task.group, roles) as (env, members):
            analysts = [role for role in roles if role not in {"summarizer", "editor"}]
            peer_inputs: dict[str, dict[str, str]] = {}
            if "summarizer" in roster:
                phase = "summarize"
                summary = await run_actor("summarizer", {})
                results["summarizer"] = summary
                if analysts:
                    phase = "share draft"
                    peer_inputs = await share(env, members, {"summarizer": summary.result}, analysts)
            phase = "analyze"
            async with asyncio.TaskGroup() as group:
                analyses = {role: group.create_task(run_actor(role, peer_inputs.get(role, {})))
                            for role in analysts}
            results.update({role: action.result() for role, action in analyses.items()})
            if "editor" in roster:
                phase = "share contributions"
                contributions = {role: result.result for role, result in results.items()}
                editor_inputs = await share(env, members, contributions, ["editor"]) if contributions else {"editor": {}}
                phase = "edit"
                results["editor"] = await run_actor("editor", editor_inputs["editor"])
    except (ExceptionGroup, OSError, RuntimeError, ValueError, httpx.HTTPError, TimeoutError) as error:
        LOG.warning("SLIM team execution failed group=%s phase=%s error=%s", task.group, phase, type(error).__name__)
        raise HTTPException(502, "SLIM team execution failed") from None
    LOG.info("SLIM group completed group=%s actors=%d deliveries=%d created=%d", task.group,
             len(results), deliveries, sum(result.created for result in results.values()))
    return {
        "transport": "agentbridge-slimrpc",
        "contributions": {role: result.result for role, result in results.items()},
        "actors": [{"role": role, **result.model_dump(exclude={"result"})} for role, result in results.items()],
        "deliveries": deliveries,
    }


async def stream_team(task: TeamRequest, include_outputs: bool) -> AsyncIterator[bytes]:
    # Six starts, six completions, nine sends, nine deliveries and one terminal frame.
    frames: asyncio.Queue[dict] = asyncio.Queue(maxsize=31)

    def emit(event: dict) -> None:
        if include_outputs:
            frames.put_nowait(event)
        elif event["type"] != "sending":
            frames.put_nowait({key: value for key, value in event.items() if key != "output"})

    async def produce() -> None:
        try:
            result = await run_team(task, emit)
        except HTTPException:
            frames.put_nowait({"type": "error"})
        except Exception as error:
            LOG.error("Could not stream SLIM team outcome error=%s", type(error).__name__)
            frames.put_nowait({"type": "error"})
        else:
            frames.put_nowait({"type": "result", "result": result})

    producer = asyncio.create_task(produce())
    try:
        while True:
            frame = await frames.get()
            yield (json.dumps(frame, ensure_ascii=False) + "\n").encode()
            if frame["type"] in {"result", "error"}:
                break
    finally:
        producer.cancel()
        await asyncio.gather(producer, return_exceptions=True)


@app.post("/team", response_model=None)
async def team(request: Request) -> dict | StreamingResponse:
    task = await read_task(request)
    if request.headers.get("accept") == PROGRESS_MEDIA_TYPE:
        include_outputs = request.headers.get("x-caipe-slim-progress") == "2"
        return StreamingResponse(stream_team(task, include_outputs), media_type=PROGRESS_MEDIA_TYPE)
    return await run_team(task, lambda _event: None)


if __name__ == "__main__":
    os.umask(0o077)
    SERVICE_SOCKET.unlink(missing_ok=True)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as interface:
        interface.bind(str(SERVICE_SOCKET))
        os.chown(SERVICE_SOCKET, -1, 65533)
        SERVICE_SOCKET.chmod(0o660)
        interface.listen(32)
        uvicorn.Server(uvicorn.Config(app, access_log=False)).run(sockets=[interface])
