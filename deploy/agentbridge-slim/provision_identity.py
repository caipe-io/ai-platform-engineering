"""Create a stable SLIM identity for a teammate (or the coordinator).

Writes `<keys-dir>/<agent-id>.key` (mode 0600) and prints the public binding to
add to `CAIPE_SLIM_TEAM_IDENTITIES`. The private key is never printed. Load the
key file into the team worker's Secret; the binding is public configuration.

    python provision_identity.py --keys-dir ./keys --cid <directory-cid> a2a-remote-example
    python provision_identity.py --keys-dir ./keys coordinator
"""

import argparse
import json
import os
import re
import sys
from pathlib import Path

from identity import COORDINATOR, IdentityError, did_for_key, generate_key, key_path, load_key

CID = re.compile(r"^[a-zA-Z0-9]{20,128}$")


def provision(keys_dir: Path, name: str, rotate: bool) -> str:
    """Create (or with `rotate`, replace) a key file and return its DID."""
    path = key_path(keys_dir, name)
    keys_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    key = generate_key()
    flags = os.O_WRONLY | os.O_CREAT | (os.O_TRUNC if rotate else os.O_EXCL)
    try:
        descriptor = os.open(path, flags, 0o600)
    except FileExistsError:
        raise IdentityError("A key already exists; pass --rotate to replace it") from None
    with os.fdopen(descriptor, "w", encoding="ascii") as handle:
        handle.write(key)
    os.chmod(path, 0o600)
    return did_for_key(load_key(keys_dir, name))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("name", help=f"teammate agent id (a2a-remote-...) or '{COORDINATOR}'")
    parser.add_argument("--keys-dir", type=Path, required=True)
    parser.add_argument("--cid", help="approved Directory record CID (required for teammates)")
    parser.add_argument("--rotate", action="store_true", help="replace an existing key")
    args = parser.parse_args(argv)
    if args.name != COORDINATOR and not (args.cid and CID.fullmatch(args.cid)):
        parser.error("--cid must be the teammate's approved Directory record CID")
    try:
        did = provision(args.keys_dir, args.name, args.rotate)
    except IdentityError as error:
        print(f"error: {error}", file=sys.stderr)
        return 1
    if args.name == COORDINATOR:
        print(json.dumps({"coordinator": {"did": did}}))
    else:
        print(json.dumps({args.name: {"did": did, "cid": args.cid}}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
