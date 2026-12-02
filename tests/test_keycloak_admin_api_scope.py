"""Exercise the chart wiring and the exact Admin API scope reconciler."""

import io
import json
from pathlib import Path
import subprocess
from urllib.parse import parse_qs, urlsplit
from urllib.request import Request

import pytest
import yaml


CHART = Path(__file__).resolve().parents[1] / "charts/ai-platform-engineering/charts/keycloak"


@pytest.mark.parametrize("enabled", [False, True])
def test_scope_client_list_is_opt_in_for_both_jobs(enabled: bool) -> None:
    command = [
        "helm", "template", "example", str(CHART),
        "--set", "admin.secretRef=example-admin-secret",
        "--set", "idp.enabled=true,idp.clientId=example,idp.issuer=https://idp.example.org,idp.secretRef=example-idp",
    ]
    if enabled:
        command.extend(["--set-json", 'authReconcile.adminApiClients=["example-admin"]'])
    rendered = subprocess.run(command, check=True, text=True, capture_output=True).stdout
    jobs = [item for item in yaml.safe_load_all(rendered) if item and item["kind"] == "Job"]
    targets = [job for job in jobs if job["metadata"]["name"].endswith(("-init-idp", "-auth-reconcile"))]
    assert len(targets) == 2
    for job in targets:
        env = job["spec"]["template"]["spec"]["containers"][0]["env"]
        values = [entry["value"] for entry in env if entry["name"] == "KEYCLOAK_ADMIN_API_CLIENTS"]
        assert values == (['["example-admin"]'] if enabled else [])


def test_reconcile_only_assigns_the_exact_client_once(monkeypatch: pytest.MonkeyPatch) -> None:
    source = (CHART / "scripts/init-idp.sh").read_text().split("<<'PY_ADMIN_API_SCOPE'\n", 1)[1]
    code = source.split("\nPY_ADMIN_API_SCOPE", 1)[0]
    monkeypatch.setenv("ADMIN_API_KC_URL", "http://127.0.0.1:8080")
    monkeypatch.setenv("ADMIN_API_REALM", "example")
    monkeypatch.setenv("ADMIN_API_AUTH", "Bearer test")
    monkeypatch.setenv("KEYCLOAK_ADMIN_API_CLIENTS", '["example+admin","example+admin"]')
    writes: list[str] = []

    def request(req: Request, timeout: int) -> io.BytesIO:
        assert req.headers["Authorization"] == "Bearer test"
        url = urlsplit(req.full_url)
        assert url.path.startswith("/admin/realms/example/")
        if req.method == "PUT":
            writes.append(url.path)
            return io.BytesIO()
        if url.path.endswith("/client-scopes"):
            data = [{"id": "scope-id", "name": "kc-admin-api"}]
        elif url.path.endswith("/clients"):
            assert parse_qs(url.query) == {"clientId": ["example+admin"]}
            data = [
                {"id": "unrelated-id", "clientId": "example+admin-test"},
                {"id": "client-id", "clientId": "example+admin"},
            ]
        else:
            assert url.path.endswith("/clients/client-id/default-client-scopes")
            data = [{"name": "kc-admin-api"}] if writes else []
        return io.BytesIO(json.dumps(data).encode())

    monkeypatch.setattr("urllib.request.urlopen", request)
    exec(code, {})
    exec(code, {})
    assert writes == ["/admin/realms/example/clients/client-id/default-client-scopes/scope-id"]
