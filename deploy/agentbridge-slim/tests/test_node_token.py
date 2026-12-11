import stat

import httpx
import pytest

from node_token import MIN_REMAINING_SECONDS, NodeToken, NodeTokenError


def token_client(calls: list, lifetime: int = 300, token: str = "header.payload.signature") -> httpx.AsyncClient:
    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return httpx.Response(200, json={"access_token": token, "expires_in": lifetime})
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


@pytest.fixture
def node_token(tmp_path) -> NodeToken:
    secret = tmp_path / "client-secret"
    secret.write_text("example-secret\n")
    return NodeToken("https://idp.example.test/token", "caipe-slim-team", secret, tmp_path / "token" / "node.jwt")


async def test_writes_the_token_privately_without_a_trailing_newline(node_token) -> None:
    calls: list[httpx.Request] = []
    async with token_client(calls) as client:
        path = await node_token.ensure(client)
    assert path.read_text() == "header.payload.signature"
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert calls[0].content == b"grant_type=client_credentials"
    assert calls[0].headers["authorization"].startswith("Basic ")


async def test_reuses_a_token_until_it_would_expire_during_a_turn(node_token) -> None:
    calls: list[httpx.Request] = []
    async with token_client(calls, lifetime=MIN_REMAINING_SECONDS + 120) as client:
        await node_token.ensure(client)
        await node_token.ensure(client)
    assert len(calls) == 1


@pytest.mark.parametrize("lifetime,token", [(60, "header.payload.signature"), (300, "has space"), (300, "")])
async def test_rejects_unusable_tokens(node_token, lifetime, token) -> None:
    async with token_client([], lifetime=lifetime, token=token) as client:
        with pytest.raises(NodeTokenError):
            await node_token.ensure(client)
    assert not node_token.path.exists()


async def test_errors_never_include_the_secret(node_token) -> None:
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(401, json={"error": "unauthorized_client"})
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(NodeTokenError) as error:
            await node_token.ensure(client)
    assert "example-secret" not in str(error.value)


def test_requires_https_unless_plain_http_is_allowed(tmp_path) -> None:
    with pytest.raises(NodeTokenError):
        NodeToken("http://keycloak:7080/token", "client", tmp_path / "s", tmp_path / "t")
    NodeToken("http://keycloak:7080/token", "client", tmp_path / "s", tmp_path / "t", allow_http=True)


def test_reports_missing_configuration_by_name(monkeypatch) -> None:
    monkeypatch.delenv("CAIPE_SLIM_TEAM_TOKEN_URL", raising=False)
    with pytest.raises(NodeTokenError, match="CAIPE_SLIM_TEAM_TOKEN_URL"):
        NodeToken.from_env()
