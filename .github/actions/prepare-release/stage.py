"""Stage release files in the PR index without checking out or extracting PR code."""

import os
import re
import stat
import subprocess
import sys
import tomllib
import zipfile
from pathlib import Path

LIMIT = 16 * 1024 * 1024
FILES = {"pyproject.toml", "uv.lock", "CHANGELOG.md", "docs/docusaurus.config.ts", "docs/src/pages/index.tsx"}


def git(*args: str, data: bytes | None = None) -> bytes:
    return subprocess.run(["git", *args], input=data, capture_output=True, check=True).stdout


def stage(directory: Path, head: str, version: str) -> None:
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        raise ValueError("Invalid stable version")
    expected = set()
    for entry in git("ls-tree", "-rz", head).split(b"\0"):
        if not entry:
            continue
        metadata, name = entry.decode().split("\t", 1)
        if name in FILES or re.fullmatch(r"charts/(?:[\w.-]+/)*Chart\.yaml", name):
            if not metadata.startswith("100644 "):
                raise ValueError("Release targets must be regular files")
            expected.add(name)
    if not FILES < expected:
        raise ValueError("Missing version files or charts in PR")

    (archive,) = (path for path in directory.rglob("*") if path.is_file())
    if archive.stat().st_size > LIMIT:
        raise ValueError("Oversized release archive")
    with zipfile.ZipFile(archive) as bundle:
        entries = bundle.infolist()
        if len(entries) != len(expected) or set(bundle.namelist()) != expected:
            raise ValueError("Unexpected, duplicate or missing release files")
        if sum(item.file_size for item in entries) > LIMIT:
            raise ValueError("Oversized release files")
        git("read-tree", head)
        for item in entries:
            if item.orig_filename != item.filename or stat.S_IFMT(item.external_attr >> 16) not in (0, stat.S_IFREG):
                raise ValueError("Invalid release archive member")
            content = bundle.read(item)
            if item.filename == "pyproject.toml" and tomllib.loads(content.decode())["project"]["version"] != version:
                raise ValueError("Version does not match release branch")
            blob = git("hash-object", "-w", "--stdin", data=content).decode().strip()
            git("update-index", "--cacheinfo", "100644", blob, item.filename)
    if git("write-tree") == git("rev-parse", head + "^{tree}"):
        raise ValueError("No release changes")


if __name__ == "__main__":
    stage(Path(sys.argv[1]), os.environ["HEAD_SHA"], os.environ["RELEASE_VERSION"])
