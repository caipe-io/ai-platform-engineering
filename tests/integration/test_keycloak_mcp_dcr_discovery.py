"""Opt-in DCR reconciliation checks using disposable realms on Keycloak 26.8+."""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import secrets
import subprocess
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import parse_qs, urljoin, urlsplit
from uuid import uuid4

import pytest
import requests

SCRIPT = (
    Path(__file__).resolve().parents[2]
    / "charts/ai-platform-engineering/charts/keycloak/scripts/mcp-dcr.sh"
)
BASE = os.environ.get("KEYCLOAK_DCR_TEST_BASE_URL", "").rstrip("/")
TOKEN = os.environ.get("KEYCLOAK_DCR_TEST_ADMIN_TOKEN", "")
pytestmark = pytest.mark.skipif(
    not BASE or not TOKEN, reason="Requires an approved disposable-realm Keycloak test target"
)

RESOURCE = "http://localhost:3000/api/mcp"
REDIRECT_URI = "http://127.0.0.1:52818/callback"


class _FormFields(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.actions: list[str] = []
        self.hidden: dict[str, str] = {}

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attributes = dict(attrs)
        if tag == "form" and attributes.get("action"):
            self.actions.append(str(attributes["action"]))
        if tag == "input" and attributes.get("type") == "hidden" and attributes.get("name"):
            self.hidden[str(attributes["name"])] = str(attributes.get("value") or "")


def _jwt_payload(token: str) -> dict:
    payload = token.split(".")[1]
    return json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))


def _authorize_and_refresh(
    metadata: dict,
    registered_client: dict,
    username: str,
    password: str,
    scopes: str,
) -> None:
    client_id = registered_client["client_id"]
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
    state = secrets.token_urlsafe(24)
    params = {
        "client_id": client_id,
        "response_type": "code",
        "redirect_uri": REDIRECT_URI,
        "resource": RESOURCE,
        "scope": scopes,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
        "state": state,
    }
    with requests.Session() as browser:
        issuer = urlsplit(metadata["issuer"])
        loopback = issuer.scheme == "http" and issuer.hostname in {"localhost", "127.0.0.1", "::1"}

        def accept_loopback_cookies() -> None:
            # The browser equivalent treats loopback HTTP as secure for cookies.
            if loopback:
                for cookie in browser.cookies:
                    cookie.secure = False

        response = browser.get(metadata["authorization_endpoint"], params=params, timeout=20)
        assert response.status_code == 200, "Browser login form unavailable"
        accept_loopback_cookies()
        login = _FormFields()
        login.feed(response.text)
        action = next(value for value in login.actions if "/login-actions/authenticate" in value)
        response = browser.post(
            urljoin(response.url, action),
            data={**login.hidden, "username": username, "password": password},
            allow_redirects=False,
            timeout=20,
        )
        stage = "authentication"
        redirect = urlsplit(response.headers.get("Location", ""))
        if (response.status_code == 302 and redirect.netloc == issuer.netloc and
                redirect.path.endswith("/login-actions/required-action")):
            accept_loopback_cookies()
            response = browser.get(redirect.geturl(), allow_redirects=False, timeout=20)
        if response.status_code == 200:
            accept_loopback_cookies()
            consent = _FormFields()
            consent.feed(response.text)
            action = next(value for value in consent.actions if "/login-actions/consent" in value)
            response = browser.post(
                urljoin(response.url, action),
                data={**consent.hidden, "accept": "Yes"},
                allow_redirects=False,
                timeout=20,
            )
            stage = "consent"
        errors = re.findall(r'<(?:p|span) class="[^"]*(?:alert|instruction)[^"]*"[^>]*>([^<]+)', response.text)
        assert response.status_code == 302, f"Keycloak {stage} did not redirect to the MCP client: {errors}"
        redirect = urlsplit(response.headers["Location"])
        assert redirect._replace(query="", fragment="").geturl() == REDIRECT_URI
        callback = parse_qs(redirect.query)
        assert callback.get("state") == [state]
        assert "code" in callback, "Keycloak did not return an authorization code"

    exchange = requests.post(
        metadata["token_endpoint"],
        data={
            "grant_type": "authorization_code",
            "client_id": client_id,
            "redirect_uri": REDIRECT_URI,
            "resource": RESOURCE,
            "code": callback["code"][0],
            "code_verifier": verifier,
        },
        timeout=20,
    )
    exchange.raise_for_status()
    tokens = exchange.json()
    refresh = requests.post(
        metadata["token_endpoint"],
        data={
            "grant_type": "refresh_token",
            "client_id": client_id,
            "resource": RESOURCE,
            "refresh_token": tokens["refresh_token"],
        },
        timeout=20,
    )
    refresh.raise_for_status()
    assert _jwt_payload(tokens["refresh_token"])["typ"] == ("Offline" if "offline_access" in scopes else "Refresh")
    for issued in (tokens, refresh.json()):
        claims = _jwt_payload(issued["access_token"])
        assert claims["aud"] in (RESOURCE, [RESOURCE])
        assert claims["email"] == "test-user@example.test"
        assert claims["azp"] == client_id
        assert claims["sid"]
        assert claims["typ"] == "Bearer"
        assert "caipe-mcp-dcr" in claims["scope"].split()
        assert "act" not in claims


@pytest.mark.parametrize("existing_scope", [False, True], ids=["new-realm", "existing-scope"])
def test_first_party_scope_is_hidden_but_remains_restricted(existing_scope: bool) -> None:
    realm = f"example-dcr-{uuid4().hex[:12]}"
    headers = {"Authorization": f"Bearer {TOKEN}"}
    admin = f"{BASE}/admin/realms/{realm}"
    response = requests.post(
        f"{BASE}/admin/realms",
        headers=headers,
        json={
            "realm": realm,
            "enabled": True,
            "clients": [{"clientId": name, "enabled": True} for name in ("caipe-ui", "caipe-platform")],
        },
        timeout=20,
    )
    response.raise_for_status()

    def reconcile() -> None:
        result = subprocess.run(
            ["sh", "-c", '. "$DCR_TEST_SCRIPT"; _reconcile_mcp_dynamic_client_registration "$DCR_TEST_AUTH"'],
            env={
                **os.environ,
                "DCR_TEST_SCRIPT": str(SCRIPT),
                "DCR_TEST_AUTH": f"Authorization: Bearer {TOKEN}",
                "KC_URL": BASE,
                "REALM": realm,
                "MCP_DCR_RESOURCE_URL": RESOURCE,
                "MCP_DCR_PLATFORM_CLIENT_IDS": "caipe-ui,caipe-platform",
            },
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
        assert result.returncode == 0, result.stderr

    try:
        # The fixture isolates scope policy from registration-origin policy.
        components = requests.get(f"{admin}/components", headers=headers, timeout=20).json()
        for component in components:
            if component.get("providerId") == "trusted-hosts" and component.get("subType") == "anonymous":
                requests.delete(
                    f"{admin}/components/{component['id']}", headers=headers, timeout=20
                ).raise_for_status()
        # These identity scopes are part of the CAIPE realm contract.
        scopes = requests.get(f"{admin}/client-scopes", headers=headers, timeout=20).json()
        for name in ("groups", "org"):
            if not any(scope["name"] == name for scope in scopes):
                requests.post(
                    f"{admin}/client-scopes",
                    headers=headers,
                    json={"name": name, "protocol": "openid-connect"},
                    timeout=20,
                ).raise_for_status()
        reconcile()
        scopes = requests.get(f"{admin}/client-scopes", headers=headers, timeout=20).json()
        scope = next(item for item in scopes if item["name"] == "caipe-platform-api")
        url = f"{admin}/client-scopes/{scope['id']}"
        if existing_scope:
            scope["attributes"]["include.in.openid.provider.metadata"] = "true"
            scope["attributes"]["example.setting"] = "preserve"
            requests.put(url, headers=headers, json=scope, timeout=20).raise_for_status()
            reconcile()
        updated = requests.get(url, headers=headers, timeout=20).json()
        assert updated["attributes"]["include.in.openid.provider.metadata"] == "false"
        assert updated["protocolMappers"] == scope["protocolMappers"]
        if existing_scope:
            assert updated["attributes"]["example.setting"] == "preserve"
        metadata = requests.get(
            f"{BASE}/realms/{realm}/.well-known/openid-configuration", timeout=20
        ).json()
        assert "caipe-platform-api" not in metadata["scopes_supported"]
        assert "caipe-mcp-dcr" in metadata["scopes_supported"]
        for client in requests.get(f"{admin}/clients", headers=headers, timeout=20).json():
            if client["clientId"] in ("caipe-ui", "caipe-platform"):
                assigned = requests.get(
                    f"{admin}/clients/{client['id']}/default-client-scopes", headers=headers, timeout=20
                ).json()
                assert any(item["name"] == "caipe-platform-api" for item in assigned)
        for scope_request, expected in [
            ("openid profile caipe-mcp-dcr", 201),
            ("openid caipe-platform-api", 403),
        ]:
            registration = requests.post(
                metadata["registration_endpoint"],
                json={
                    "client_name": "Example DCR validation",
                    "redirect_uris": [REDIRECT_URI],
                    "grant_types": ["authorization_code", "refresh_token"],
                    "response_types": ["code"],
                    "token_endpoint_auth_method": "none",
                    "scope": scope_request,
                },
                timeout=20,
            )
            assert registration.status_code == expected, registration.json().get("error_description")
            if expected == 403:
                assert registration.json()["error"] == "insufficient_scope"
        username = "test-user"
        password = secrets.token_urlsafe(24)
        requests.post(
            f"{admin}/users",
            headers=headers,
            json={
                "username": username,
                "email": "test-user@example.test",
                "emailVerified": True,
                "enabled": True,
                "firstName": "Test",
                "lastName": "User",
                "credentials": [{"type": "password", "value": password, "temporary": False}],
            },
            timeout=20,
        ).raise_for_status()
        scopes = "openid caipe-mcp-dcr offline_access" if existing_scope else "openid caipe-mcp-dcr"
        registration = requests.post(
            metadata["registration_endpoint"],
            json={
                "client_name": "Example installed MCP client",
                "redirect_uris": [REDIRECT_URI],
                "grant_types": ["authorization_code", "refresh_token"],
                "response_types": ["code"],
                "token_endpoint_auth_method": "none",
                "scope": scopes,
            },
            timeout=20,
        )
        registration.raise_for_status()
        registered = registration.json()
        clients = requests.get(
            f"{admin}/clients", headers=headers, params={"clientId": registered["client_id"]}, timeout=20
        )
        clients.raise_for_status()
        client = next(item for item in clients.json() if item["clientId"] == registered["client_id"])
        assert client["consentRequired"] is True
        assert client["directAccessGrantsEnabled"] is False
        assert client["serviceAccountsEnabled"] is False
        assert client["attributes"]["pkce.code.challenge.method"] == "S256"
        _authorize_and_refresh(metadata, registered, username, password, scopes)
    finally:
        requests.delete(admin, headers=headers, timeout=20).raise_for_status()
        assert requests.get(admin, headers=headers, timeout=20).status_code == 404
