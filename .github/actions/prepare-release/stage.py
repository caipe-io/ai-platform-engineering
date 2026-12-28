"""Package generated files and validate them independently on the publisher."""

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


def release_files(head: str) -> set[str]:
    expected = set()
    violations = []
    for entry in git("ls-tree", "-rz", head).split(b"\0"):
        if not entry:
            continue
        metadata, name = os.fsdecode(entry).split("\t", 1)
        is_chart = name.startswith("charts/") and name.endswith("/Chart.yaml")
        if is_chart:
            invalid = sorted(set(re.findall(r"[^\w./-]", name)))
            if invalid:
                # Keep untrusted paths on one log line and escape workflow commands.
                detail = f"  {name!a} — unsupported characters: {invalid!a}"
                violations.append(detail.replace("::", r"\x3a\x3a").replace("##[", r"\x23\x23["))
                continue
        if name in FILES or is_chart:
            if not metadata.startswith("100644 "):
                raise ValueError("Release targets must be regular files")
            expected.add(name)
    if violations:
        raise SystemExit(
            "Unsupported Helm chart directory names:\n"
            + "\n".join(violations)
            + "\nAllowed characters: letters, digits, underscores, hyphens and dots."
            "\nRename the affected directories and re-run the workflow."
        )
    if not FILES < expected:
        raise ValueError("Missing version files or charts in PR")

    return expected


def pack(archive: Path) -> None:
    files = release_files("HEAD")
    with zipfile.ZipFile(archive, "x", compression=zipfile.ZIP_STORED) as bundle:
        for name in sorted(files):
            path = Path(name)
            if path.is_symlink() or not path.is_file() or not path.resolve().is_relative_to(Path.cwd()):
                raise ValueError("Invalid generated file")
            bundle.write(path, name)
    if archive.stat().st_size > LIMIT:
        raise ValueError("Oversized release archive")


def stage(directory: Path, head: str, version: str) -> None:
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        raise ValueError("Invalid stable version")
    expected = release_files(head)
    (archive,) = (path for path in directory.rglob("*") if path.is_file())
    if archive.stat().st_size > LIMIT:
        raise ValueError("Oversized release archive")
    with zipfile.ZipFile(archive) as bundle:
        entries = bundle.infolist()
        if len(entries) != len(expected) or set(bundle.namelist()) != expected:
            raise ValueError("Unexpected, duplicate or missing release files")
        if sum(item.file_size for item in entries) > LIMIT:
            raise ValueError("Oversized release files")
        for item in entries:
            if item.orig_filename != item.filename or stat.S_IFMT(item.external_attr >> 16) not in (0, stat.S_IFREG):
                raise ValueError("Invalid release archive member")
            # Never invoke a decompressor on producer-controlled size metadata.
            if item.compress_type != zipfile.ZIP_STORED or item.compress_size != item.file_size:
                raise ValueError("Expected uncompressed release files with matching sizes")
        git("read-tree", head)
        for item in entries:
            content = bundle.read(item)
            if len(content) != item.file_size:
                raise ValueError("Truncated release file")
            if item.filename == "pyproject.toml" and tomllib.loads(content.decode())["project"]["version"] != version:
                raise ValueError("Version does not match release branch")
            blob = git("hash-object", "-w", "--stdin", data=content).decode().strip()
            git("update-index", "--cacheinfo", "100644", blob, item.filename)
    if git("write-tree") == git("rev-parse", head + "^{tree}"):
        raise ValueError("No release changes")


if __name__ == "__main__":
    if sys.argv[1] == "validate":
        release_files("HEAD")
    elif sys.argv[1] == "pack":
        pack(Path(sys.argv[2]))
    else:
        stage(Path(sys.argv[1]), os.environ["HEAD_SHA"], os.environ["RELEASE_VERSION"])
