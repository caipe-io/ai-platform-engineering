"""Keycloak token for connecting team members to the shared SLIM node.

AgentBridge has no OIDC client, but it sends the contents of
`SLIM_AUTH_TOKEN_FILE` as a bearer token and reloads the file when it changes.
This module keeps that file current with a client-credentials token.
"""

import asyncio
import os
import tempfile
import time
from pathlib import Path

import httpx

# A team turn runs for at most two minutes, so a token must outlive one.
MIN_REMAINING_SECONDS = 180


class NodeTokenError(Exception):
    """A token could not be obtained. The message never contains secrets."""


class NodeToken:
    def __init__(
        self, token_url: str, client_id: str, secret_file: Path, token_file: Path, allow_http: bool = False,
    ) -> None:
        # Plain HTTP is only for a private network such as a local Compose stack.
        if not token_url.startswith("https://") and not (allow_http and token_url.startswith("http://")):
            raise NodeTokenError("The token URL must use HTTPS")
        self._token_url = token_url
        self._client_id = client_id
        self._secret_file = secret_file
        self.path = token_file
        self._expires_at = 0.0
        self._lock = asyncio.Lock()

    @classmethod
    def from_env(cls) -> "NodeToken":
        try:
            return cls(
                os.environ["CAIPE_SLIM_TEAM_TOKEN_URL"],
                os.environ["CAIPE_SLIM_TEAM_CLIENT_ID"],
                Path(os.environ["CAIPE_SLIM_TEAM_CLIENT_SECRET_FILE"]),
                Path(os.environ.get("CAIPE_SLIM_TEAM_TOKEN_FILE", "/run/slim-team/token/node.jwt")),
                allow_http=os.environ.get("CAIPE_SLIM_TEAM_TOKEN_URL_ALLOW_HTTP") == "true",
            )
        except KeyError as missing:
            raise NodeTokenError(f"{missing.args[0]} is not set") from None

    async def ensure(self, client: httpx.AsyncClient | None = None) -> Path:
        """Return the token file, refreshing it when it would expire during a turn."""
        async with self._lock:
            if self._expires_at - time.time() > MIN_REMAINING_SECONDS:
                return self.path
            token, lifetime = await self._fetch(client)
            self._write(token)
            self._expires_at = time.time() + lifetime
            return self.path

    async def _fetch(self, client: httpx.AsyncClient | None) -> tuple[str, int]:
        try:
            secret = self._secret_file.read_text(encoding="utf-8").strip()
        except OSError:
            raise NodeTokenError("The client secret file is unreadable") from None
        owned = client is None
        client = client or httpx.AsyncClient(timeout=10, trust_env=False)
        try:
            response = await client.post(self._token_url, data={"grant_type": "client_credentials"},
                                         auth=(self._client_id, secret))
            response.raise_for_status()
            body = response.json()
            token, lifetime = body["access_token"], int(body["expires_in"])
        except (httpx.HTTPError, KeyError, TypeError, ValueError):
            raise NodeTokenError("The identity provider did not issue a node token") from None
        finally:
            if owned:
                await client.aclose()
        if not isinstance(token, str) or not token or any(c.isspace() for c in token):
            raise NodeTokenError("The identity provider returned an unusable token")
        if lifetime <= MIN_REMAINING_SECONDS:
            raise NodeTokenError("Node tokens must live longer than one team turn")
        return token, lifetime

    def _write(self, token: str) -> None:
        # Atomic replace so AgentBridge never reads a partial token. No trailing
        # newline: AgentBridge sends the file contents verbatim.
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        descriptor, temporary = tempfile.mkstemp(dir=self.path.parent, prefix=".node-")
        try:
            with os.fdopen(descriptor, "w", encoding="ascii") as handle:
                handle.write(token)
            os.chmod(temporary, 0o600)
            os.replace(temporary, self.path)
        except BaseException:
            Path(temporary).unlink(missing_ok=True)
            raise
