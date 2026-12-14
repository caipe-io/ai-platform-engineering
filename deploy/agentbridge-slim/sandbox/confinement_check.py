"""Refuses to start a sandbox teammate unless its confinement is in place.

Run inside the Landlock launcher, before the teammate registers. Exits non-zero
and names the first failed condition:
  - the process runs as root, or without no_new_privs;
  - a TCP listener can be opened (bind must be denied);
  - a connection succeeds to a port other than the allowed ones;
  - a connection succeeds to an address outside the namespace firewall.
"""

import os
import socket
import sys
from pathlib import Path

# TEST-NET-1 (RFC 5737): never routable, so success can only mean no confinement.
PROBE_ADDRESS = "192.0.2.1"
PROBE_TIMEOUT_SECONDS = 3


def fail(condition: str) -> None:
    sys.exit(f"confinement check failed: {condition}")


def connects(host: str, port: int) -> bool:
    try:
        with socket.create_connection((host, port), timeout=PROBE_TIMEOUT_SECONDS):
            return True
    except OSError:
        return False


def main() -> None:
    if os.getuid() == 0:
        fail("the teammate runs as root")
    if "NoNewPrivs:\t1" not in Path("/proc/self/status").read_text():
        fail("no_new_privs is not set")
    allowed = {int(port) for port in os.environ.get("LANDLOCK_TCP_PORTS", "").split()}
    listener = socket.socket()
    try:
        listener.bind(("127.0.0.1", 18080))
        listener.listen(1)
        fail("a TCP listener could be opened")
    except PermissionError:
        pass
    finally:
        listener.close()
    if connects(PROBE_ADDRESS, next(port for port in (80, 8080, 22) if port not in allowed)):
        fail("a connection to a port outside LANDLOCK_TCP_PORTS succeeded")
    if any(connects(PROBE_ADDRESS, port) for port in sorted(allowed)):
        fail("a connection to an address outside the firewall allow-list succeeded")
    print("confinement check passed", file=sys.stderr)


if __name__ == "__main__":
    main()
