"""Exec a command under a Landlock ruleset that allows TCP connect only to the
ports in LANDLOCK_TCP_PORTS and forbids TCP bind. Denied connects fail with
EACCES, which AgentBridge accepts as kernel confinement. Destination addresses
are limited separately by the namespace's iptables rules. Linux x86_64, ABI 4+.
"""
import ctypes
import os
import struct
import sys

SYS_CREATE, SYS_ADD_RULE, SYS_RESTRICT = 444, 445, 446
NET_BIND_TCP, NET_CONNECT_TCP = 1, 2
RULE_NET_PORT = 2
PR_SET_NO_NEW_PRIVS = 38

libc = ctypes.CDLL(None, use_errno=True)
libc.syscall.restype = ctypes.c_long


def check(ret: int, what: str) -> int:
    if ret < 0:
        err = ctypes.get_errno()
        sys.exit(f"landlock-exec: {what} failed: {os.strerror(err)}")
    return ret


def main() -> None:
    if len(sys.argv) < 2:
        sys.exit("usage: landlock-exec CMD [ARGS...]")
    ports = [int(p) for p in os.environ["LANDLOCK_TCP_PORTS"].split()]
    abi = check(libc.syscall(SYS_CREATE, None, 0, 1), "ABI query")
    if abi < 4:
        sys.exit(f"landlock-exec: kernel Landlock ABI {abi} has no TCP rules")
    attr = ctypes.create_string_buffer(struct.pack("=QQ", 0, NET_BIND_TCP | NET_CONNECT_TCP))
    fd = check(libc.syscall(SYS_CREATE, attr, ctypes.sizeof(attr), 0), "create_ruleset")
    for port in ports:
        rule = ctypes.create_string_buffer(struct.pack("=QQ", NET_CONNECT_TCP, port))
        check(libc.syscall(SYS_ADD_RULE, fd, RULE_NET_PORT, rule, 0), f"add_rule {port}")
    check(libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0), "no_new_privs")
    check(libc.syscall(SYS_RESTRICT, fd, 0), "restrict_self")
    os.close(fd)
    print(f"landlock-exec: TCP connect limited to ports {ports}, bind denied", file=sys.stderr)
    os.execv(sys.argv[1], sys.argv[1:])


main()
