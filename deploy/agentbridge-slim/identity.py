"""Stable Ed25519 identities for SLIM team members.

Each teammate's key is a file `<keys_dir>/<agent_id>.key` holding the base64 of
a 32-byte Ed25519 seed, the format AgentBridge reads from `POLIS_AGENT_KEY`.
The DID is always derived from the key, never stored next to it, so a key and
the DID the BFF expects can be compared on every turn.
"""

import base64
import binascii
import re
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat, PublicFormat

COORDINATOR = "coordinator"
AGENT_ID = re.compile(r"^a2a-remote-[a-z0-9-]{1,120}$")
DID_KEY = re.compile(r"^did:key:z6Mk[1-9A-HJ-NP-Za-km-z]{44}$")
_ED25519_MULTICODEC = b"\xed\x01"
_BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"


class IdentityError(Exception):
    """A key is missing, unreadable or malformed. The message never contains key material."""


def _base58btc(data: bytes) -> str:
    number = int.from_bytes(data, "big")
    encoded = ""
    while number:
        number, remainder = divmod(number, 58)
        encoded = _BASE58[remainder] + encoded
    return "1" * (len(data) - len(data.lstrip(b"\0"))) + encoded


def _seed(encoded: str) -> bytes:
    try:
        seed = base64.b64decode(encoded.strip(), validate=True)
    except (binascii.Error, ValueError):
        raise IdentityError("Key is not valid base64") from None
    if len(seed) != 32:
        raise IdentityError("Key is not a 32-byte Ed25519 seed")
    return seed


def did_for_key(encoded: str) -> str:
    """Return the `did:key` for a base64 Ed25519 seed."""
    public = Ed25519PrivateKey.from_private_bytes(_seed(encoded)).public_key()
    raw = public.public_bytes(Encoding.Raw, PublicFormat.Raw)
    return "did:key:z" + _base58btc(_ED25519_MULTICODEC + raw)


def key_path(keys_dir: Path, name: str) -> Path:
    """Return the key file for an agent id or the coordinator, refusing anything else."""
    if name != COORDINATOR and not AGENT_ID.fullmatch(name):
        raise IdentityError("Not a teammate agent id")
    return keys_dir / f"{name}.key"


def load_key(keys_dir: Path, name: str) -> str:
    """Read and validate a key file. Returns the base64 seed for `POLIS_AGENT_KEY`."""
    try:
        encoded = key_path(keys_dir, name).read_text(encoding="ascii").strip()
    except (OSError, UnicodeDecodeError):
        raise IdentityError("Key file is missing or unreadable") from None
    _seed(encoded)
    return encoded


def generate_key() -> str:
    """Create a new base64 Ed25519 seed."""
    seed = Ed25519PrivateKey.generate().private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption())
    return base64.b64encode(seed).decode("ascii")
