"""Private provision-and-invoke endpoint for the approved team templates."""

import asyncio
import json
import logging
import os
import re
import socket
from pathlib import Path
from typing import Literal

import httpx
import uvicorn
from fastapi import FastAPI, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, ValidationError


MAX_BODY = 65536
Role = Literal["summarizer", "reviewer", "risk", "actions", "evidence", "editor"]
LOG = logging.getLogger("uvicorn.error")
app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
locks = [asyncio.Lock() for _ in range(64)]
capacity = asyncio.Semaphore(6)


class Assignment(BaseModel):
    model_config = ConfigDict(extra="forbid")
    actor_key: str = Field(pattern=r"^[a-f0-9]{32}$")
    role: Role
    source: str = Field(min_length=1, max_length=4000)
    contributions: dict[Role, str]


def cli(*arguments: str) -> tuple[str, ...]:
    return (os.environ["ATE_CLI"], "--kubeconfig", os.environ["ATE_KUBECONFIG"], *arguments,
            "--atespace", os.environ["ATE_TEAM_SPACE"])


async def stop(process: asyncio.subprocess.Process) -> None:
    if process.returncode is None:
        process.terminate()
        try:
            await asyncio.wait_for(process.wait(), 2)
        except asyncio.TimeoutError:
            process.kill()
            await process.wait()


async def command(*args: str, timeout: float = 15) -> tuple[int, bytes, bytes]:
    process = await asyncio.create_subprocess_exec(*cli(*args), stdout=asyncio.subprocess.PIPE,
                                                   stderr=asyncio.subprocess.PIPE)
    try:
        output, errors = await asyncio.wait_for(process.communicate(), timeout)
        return process.returncode or 0, output, errors
    finally:
        await stop(process)


async def get_or_create(name: str, template: str) -> tuple[dict, bool]:
    code, out, err = await command("get", "actor", name, "-o", "json")
    if code == 0:
        actor = json.loads(out)
        created = False
    else:
        if b"NotFound" not in err and b"not found" not in err.lower():
            raise RuntimeError("Substrate actor lookup failed")
        code, out, _ = await command("create", "actor", name, "--template", template, "-o", "json")
        if code:
            raise RuntimeError("Substrate actor creation failed")
        actor = json.loads(out)
        created = True
    if (actor.get("metadata", {}).get("name") != name or
            actor.get("actorTemplate", {}).get("name") != template or
            not actor.get("metadata", {}).get("uid")):
        raise RuntimeError("Substrate actor did not match the approved template")
    return actor, created


async def proxy_port(output: asyncio.StreamReader) -> int:
    while line := await output.readline():
        match = re.fullmatch(rb"Proxying 127\.0\.0\.1:([0-9]{1,5}) -> [^\r\n]+\r?\n", line)
        if match:
            return int(match[1])
    raise RuntimeError("Substrate actor proxy did not start")


async def invoke(name: str, task: Assignment) -> str:
    proxy = await asyncio.create_subprocess_exec(
        *cli("proxy", "actor", name, "0:8080", "--address", "127.0.0.1"),
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
    )
    try:
        assert proxy.stdout is not None
        port = await asyncio.wait_for(proxy_port(proxy.stdout), 15)
        async with httpx.AsyncClient(timeout=20, trust_env=False) as client:
            async with client.stream("POST", f"http://127.0.0.1:{port}/", json={
                "source": task.source, "contributions": task.contributions,
            }) as response:
                response.raise_for_status()
                data = bytearray()
                async for chunk in response.aiter_bytes():
                    data.extend(chunk)
                    if len(data) > MAX_BODY:
                        raise ValueError("Actor output exceeded its bound")
        result = json.loads(data).get("result")
        if not isinstance(result, str) or not 0 < len(result) <= 4000:
            raise ValueError("Invalid actor result")
        return result
    finally:
        await stop(proxy)


async def suspend(name: str) -> None:
    try:
        code, _, _ = await command("suspend", "actor", name, "--mode", "sync", timeout=12)
        if code:
            LOG.warning("Substrate suspension did not complete actor=%s", name)
    except (asyncio.TimeoutError, OSError):
        LOG.warning("Substrate suspension exceeded its deadline actor=%s", name)


@app.post("/invoke")
async def run(request: Request) -> dict[str, str | bool]:
    raw = bytearray()
    async for chunk in request.stream():
        if len(raw) + len(chunk) > MAX_BODY:
            raise HTTPException(413, "Assignment too large")
        raw.extend(chunk)
    try:
        task = Assignment.model_validate_json(raw)
        if any(len(value) > 4000 for value in task.contributions.values()):
            raise ValueError("Contribution too large")
    except (ValidationError, ValueError):
        raise HTTPException(400, "Invalid assignment") from None
    name = f"team-{task.actor_key}"
    template = f"slim-{task.role}-v1"
    lock = locks[int(task.actor_key[:2], 16) % len(locks)]
    try:
        async with capacity, lock:
            actor, created = await get_or_create(name, template)
            try:
                result = await invoke(name, task)
            finally:
                await suspend(name)
    except (httpx.HTTPError, OSError, asyncio.TimeoutError, TypeError, ValueError, RuntimeError) as error:
        LOG.warning("Substrate assignment failed actor=%s kind=%s", name, type(error).__name__)
        raise HTTPException(502, "Substrate assignment failed") from None
    uid = actor["metadata"]["uid"]
    LOG.info("Substrate assignment actor=%s uid=%s role=%s created=%s", name, uid, task.role, created)
    return {"result": result, "actor": name, "uid": uid, "created": created}


if __name__ == "__main__":
    os.umask(0o077)
    address = Path(os.environ["ATE_BROKER_SOCKET"])
    address.unlink(missing_ok=True)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as interface:
        interface.bind(str(address))
        address.chmod(0o660)
        interface.listen(16)
        uvicorn.Server(uvicorn.Config(app, access_log=False)).run(sockets=[interface])
