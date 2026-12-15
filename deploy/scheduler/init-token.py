"""Create a private scheduler credential without logging or rotating it on restart."""

import argparse
import os
import secrets
import tempfile
from pathlib import Path


MINIMUM_TOKEN_LENGTH = 32
PUBLIC_TOKENS = {
    "caipe-scheduler-local-token",
    "dev-only-not-a-real-token",
}


def validate_token(token: str) -> None:
    if (
        len(token) < MINIMUM_TOKEN_LENGTH
        or token in PUBLIC_TOKENS
        or any(character.isspace() for character in token)
    ):
        raise ValueError(
            "Use a private scheduler token of at least 32 non-whitespace characters"
        )


def initialize_token(path: Path, configured: str = "", *, rotate: bool = False) -> None:
    if configured:
        validate_token(configured)
    if path.exists() and not rotate:
        current = path.read_text(encoding="utf-8").strip()
        validate_token(current)
        if configured and not secrets.compare_digest(current, configured):
            raise ValueError(
                "Token differs from persisted credential; stop both services and explicitly rotate"
            )
        return

    token = configured or secrets.token_urlsafe(48)
    path.parent.mkdir(parents=True, exist_ok=True)
    file_descriptor, temporary = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(file_descriptor, "w", encoding="utf-8") as stream:
            stream.write(token + "\n")
            stream.flush()
            os.fsync(stream.fileno())
            os.fchmod(stream.fileno(), 0o644)
        if rotate:
            os.replace(temporary, path)
        else:
            try:
                os.link(temporary, path)
            except FileExistsError:
                initialize_token(path, configured)
    finally:
        Path(temporary).unlink(missing_ok=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rotate", action="store_true")
    arguments = parser.parse_args()
    initialize_token(
        Path("/home/app/token"),
        os.environ.get("SCHEDULER_SERVICE_TOKEN", ""),
        rotate=arguments.rotate,
    )
