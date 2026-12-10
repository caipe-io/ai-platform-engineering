"""Bounded skills for the Substrate team demo."""

import argparse
import json
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


ROLES = ("summarizer", "reviewer", "risk", "actions", "evidence", "editor")
MAX_BODY = 32768


def evaluate(role: str, source: str, contributions: dict[str, str]) -> str:
    sentences = [part.strip() for part in re.split(r"(?<=[.!?])\s+|\n+", source) if part.strip()]
    draft = contributions.get("summarizer", "")
    if role == "summarizer":
        return "\n".join(f"- {sentence}" for sentence in sentences[:2])
    if role == "reviewer":
        points = [line.removeprefix("- ") for line in draft.splitlines() if line.strip()]
        supported = sum(point in source for point in points)
        return f"{supported} of {len(points)} draft points are supported by the source."
    if role == "editor":
        return "\n".join(f"{key.capitalize()} — {value[:500]}" for key, value in contributions.items())
    keywords = {
        "risk": r"\b(rollback|risk|blocked|blocker|failure|pending)\b",
        "actions": r"\b(assign\w*|needs?|must|follow-up|schedule\w*|action)\b",
        "evidence": r"\b(pass\w*|verif\w*|tests?|evidence|checked)\b",
    }
    matches = [sentence for sentence in sentences if re.search(keywords[role], sentence, re.I)]
    return " ".join(matches[:2]) or "The source does not state a relevant detail."


def handler_for(role: str) -> type[BaseHTTPRequestHandler]:
    class TeammateHandler(BaseHTTPRequestHandler):
        def reply(self, code: int, value: dict[str, str]) -> None:
            data = json.dumps(value).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self) -> None:
            if self.path == "/healthz":
                self.reply(200, {"status": "ready", "role": role})
            else:
                self.reply(404, {"error": "unknown route"})

        def do_POST(self) -> None:
            if self.path != "/":
                self.reply(404, {"error": "unknown route"})
                return
            self.connection.settimeout(5)
            try:
                size = int(self.headers.get("Content-Length", "0"))
                if not 0 < size <= MAX_BODY:
                    raise ValueError("size")
                data = json.loads(self.rfile.read(size))
                source, contributions = data["source"], data["contributions"]
                if not isinstance(source, str) or not 0 < len(source) <= 4000 or not isinstance(contributions, dict):
                    raise ValueError("text")
                if any(key not in ROLES or not isinstance(value, str) or len(value) > 4000
                       for key, value in contributions.items()):
                    raise ValueError("contribution")
            except (KeyError, TypeError, ValueError, TimeoutError):
                self.reply(400, {"error": "expected bounded source and contributions"})
                return
            self.reply(200, {"result": evaluate(role, source, contributions)[:4000]})

        def log_message(self, format: str, *args: object) -> None:
            return

    return TeammateHandler


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--role", required=True, choices=ROLES)
    ThreadingHTTPServer(("0.0.0.0", 8080), handler_for(parser.parse_args().role)).serve_forever()
