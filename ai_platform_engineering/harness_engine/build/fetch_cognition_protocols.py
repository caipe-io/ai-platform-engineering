"""Fetch pinned IOC protocol CLI sources for the Deep Agents image."""

import hashlib
import sys
from pathlib import Path
from urllib.request import urlopen

REVISION = "25b09bfbbeda08e91ffad28e8b0480c82f88ded9"
SCRIPTS = {
    "accord-initiator": "d6d718d4a6035a7fd39840c50b419ed1b157c39c16cfa238d8f7bba7446b8722",
    "concord-initiator": "266d31474201800869c79eade3b50b022cf67ed024e2e955bd2c283a068a0afe",
    "concord-receiver": "20cfbf6d054e865dfa9cc9809a425f41740f428c16a48e20e22c223ef7e52614",
}


def fetch_scripts(destination: Path) -> None:
    destination.mkdir(parents=True, exist_ok=True)
    for skill, checksum in SCRIPTS.items():
        protocol, _ = skill.split("-", 1)
        script = f"{skill.replace('-', '_')}.py"
        url = (
            f"https://raw.githubusercontent.com/ioc-project/cognition-protocols/{REVISION}/"
            f"protocols/{protocol}/skills/{skill}/scripts/{script}"
        )
        with urlopen(url, timeout=30) as response:
            source = response.read(512 * 1024)
        if hashlib.sha256(source).hexdigest() != checksum:
            raise RuntimeError(f"Unexpected checksum for {script}")
        (destination / script).write_bytes(source)


if __name__ == "__main__":
    fetch_scripts(Path(sys.argv[1]))
