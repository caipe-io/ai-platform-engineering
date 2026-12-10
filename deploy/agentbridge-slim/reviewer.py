"""Review an extractive draft in a Substrate actor with no outbound tools."""

import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any


class ReviewHandler(BaseHTTPRequestHandler):
    def reply(self, code: int, payload: dict[str, Any]) -> None:
        content = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(content)))
        self.end_headers()
        self.wfile.write(content)

    def do_GET(self) -> None:
        if self.path == "/healthz":
            self.reply(200, {"status": "ready"})
        else:
            self.reply(404, {"error": "unknown route"})

    def do_POST(self) -> None:
        if self.path != "/":
            self.reply(404, {"error": "unknown route"})
            return
        self.connection.settimeout(5)
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 32_768:
                raise ValueError("size")
            data = json.loads(self.rfile.read(size))
            if not isinstance(data, dict):
                raise ValueError("payload")
            source, draft = data.get("source"), data.get("draft")
            if not all(isinstance(value, str) and value.strip() for value in (source, draft)):
                raise ValueError("text")
        except (ValueError, TimeoutError):
            self.reply(400, {"error": "expected bounded source and draft text"})
            return
        bullets = [line.strip().removeprefix("- ") for line in draft.splitlines() if line.strip()]
        unmatched = [bullet for bullet in bullets if bullet not in source]
        if unmatched:
            review = f"{len(unmatched)} of {len(bullets)} draft points need verification against the source."
        else:
            review = f"Verified all {len(bullets)} draft points against the source."
        if any(term in source.lower() and term not in draft.lower() for term in ("rollback", "owner", "deadline")):
            review += " The summary leaves out a source detail about rollback, ownership, or timing."
        self.reply(200, {"review": review})

    def log_message(self, format: str, *args: object) -> None:
        return


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 8080), ReviewHandler).serve_forever()
