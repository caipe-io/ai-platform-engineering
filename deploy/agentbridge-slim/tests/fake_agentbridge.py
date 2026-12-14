"""Stand-in for the AgentBridge CLI: `slim whoami`, `slim a2a-collaborate` and `delegate`.

Members exchange messages through files in AGENTBRIDGE_TMP_DIR. Every call is
appended to FAKE_AGENTBRIDGE_LOG so tests can check argv and environment.
"""

import json
import os
import re
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from identity import did_for_key  # noqa: E402


def main() -> int:
    args = sys.argv[1:]
    with open(os.environ["FAKE_AGENTBRIDGE_LOG"], "a", encoding="utf-8") as log:
        log.write(json.dumps({"argv": args, "env": {key: os.environ.get(key) for key in (
            "POLIS_AGENT_ID", "POLIS_AGENT_KEY", "POLIS_AUTH", "POLIS_HUMAN_SEED", "SLIM_ENDPOINT",
            "SLIM_TLS_CA", "SLIM_AUTH_TOKEN_FILE", "SLIM_MEMBER_DIDS")}}) + "\n")
    if args[:2] == ["slim", "whoami"]:
        did = os.environ.get("FAKE_AGENTBRIDGE_DID") or did_for_key(os.environ["POLIS_AGENT_KEY"])
        print(f"agent: {os.environ['POLIS_AGENT_ID']}\ndid: {did}")
        return 0
    if args[:2] == ["slim", "a2a-collaborate"]:
        options = dict(zip(args[2::2], args[3::2]))
        mailbox = Path(os.environ["AGENTBRIDGE_TMP_DIR"])
        # Every member joins every exchange, so the nth call of each member belongs together.
        exchange = len(list(mailbox.glob(f"{options['--agent-id']}.*.msg")))
        (mailbox / f"{options['--agent-id']}.{exchange}.msg").write_text(options["--message"], encoding="utf-8")
        peers = [mailbox / f"{peer}.{exchange}.msg" for peer in options["--peer-agent-ids"].split(",")]
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and not all(peer.exists() for peer in peers):
            time.sleep(0.02)
        received = [peer.read_text(encoding="utf-8") for peer in peers if peer.exists()]
        print("received:\n" + "\n".join(received))
        return 0
    if args[0] == "delegate":
        # A sandbox teammate: FAKE_SANDBOX_MODES maps a role to answer, fail, empty or slow.
        prompt = args[-1]
        role = re.search(r"You are the (\w+)", prompt)[1]
        mode = json.loads(os.environ.get("FAKE_SANDBOX_MODES") or "{}").get(role, "answer")
        locators = list(Path(os.environ["AGENTBRIDGE_TMP_DIR"], "agentbridge-local").glob("*.json"))
        target = args[args.index("--to") + 1]
        locator = json.loads(locators[0].read_text()) if len(locators) == 1 else {}
        if locator.get("did") != target or locator.get("slim_name") != f"agntcy/agentbridge/{target[8:]}-a2a":
            return 3
        if mode == "fail":
            print("agentbridge error: listener refused the task")
            return 1
        if mode == "slow":
            time.sleep(5)
        notes = prompt.count("\n[")
        print("2026-12-14T00:00:00Z INFO connecting")
        print(f"Response from '{role}' (5ms):\n" + ("" if mode == "empty" else f"{role} sandbox: {notes} notes"))
        return 0
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
