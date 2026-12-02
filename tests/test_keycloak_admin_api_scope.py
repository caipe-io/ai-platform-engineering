"""Exercise the chart wiring and the exact Admin API scope reconciler."""

import io
import json
from pathlib import Path
import runpy
import subprocess
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlsplit
from urllib.request import Request

import pytest
import yaml


PARENT_CHART = Path(__file__).resolve().parents[1] / "charts/ai-platform-engineering"
CHART = PARENT_CHART / "charts/keycloak"
RECONCILER = CHART / "scripts/reconcile-admin-api.py"


def test_token_request_retries_during_startup(monkeypatch: pytest.MonkeyPatch) -> None:
  endpoint = "http://127.0.0.1:8080/realms/master/protocol/openid-connect/token"
  replies = iter([URLError("connection refused"), HTTPError(endpoint, 503, "starting", {}, io.BytesIO())])

  def request(url: str, data: bytes, timeout: float) -> io.BytesIO:
    assert url == endpoint and data == b"grant_type=password"
    failure = next(replies, None)
    if failure:
      raise failure
    return io.BytesIO(b'{"access_token":"test"}')

  monkeypatch.setattr("urllib.request.urlopen", request)
  get_admin_token = runpy.run_path(str(RECONCILER))["get_admin_token"]
  delays: list[float] = []
  monkeypatch.setitem(get_admin_token.__globals__, "sleep", delays.append)
  assert get_admin_token("http://127.0.0.1:8080", b"grant_type=password") == "test"
  assert delays == [5, 5]


def test_token_request_fails_immediately_on_invalid_credentials(monkeypatch: pytest.MonkeyPatch) -> None:
  def request(url: str, data: bytes, timeout: float) -> io.BytesIO:
    raise HTTPError(url, 401, "invalid credentials", {}, io.BytesIO())

  monkeypatch.setattr("urllib.request.urlopen", request)
  get_admin_token = runpy.run_path(str(RECONCILER))["get_admin_token"]
  delays: list[float] = []
  monkeypatch.setitem(get_admin_token.__globals__, "sleep", delays.append)
  with pytest.raises(SystemExit, match="HTTP 401"):
    get_admin_token("http://127.0.0.1:8080", b"grant_type=password")
  assert delays == []


def test_token_request_stops_at_startup_deadline(monkeypatch: pytest.MonkeyPatch) -> None:
  timeouts: list[float] = []
  now = 0.0

  def request(url: str, data: bytes, timeout: float) -> io.BytesIO:
    timeouts.append(timeout)
    raise TimeoutError

  def sleep(seconds: float) -> None:
    nonlocal now
    now += seconds

  monkeypatch.setattr("urllib.request.urlopen", request)
  get_admin_token = runpy.run_path(str(RECONCILER))["get_admin_token"]
  monkeypatch.setitem(get_admin_token.__globals__, "STARTUP_TIMEOUT_SECONDS", 6)
  monkeypatch.setitem(get_admin_token.__globals__, "monotonic", lambda: now)
  monkeypatch.setitem(get_admin_token.__globals__, "sleep", sleep)
  with pytest.raises(SystemExit, match="within 6 seconds"):
    get_admin_token("http://127.0.0.1:8080", b"grant_type=password")
  assert timeouts == [6, 1]
  assert now == 6


@pytest.mark.parametrize("bundled", [False, True])
@pytest.mark.parametrize("clients", [None, [], ["example-admin"]])
def test_keycloak_2682_and_admin_api_scope_hook(bundled: bool, clients: list[str] | None) -> None:
  values = "keycloak." if bundled else ""
  command = [
    "helm",
    "template",
    "example",
    str(PARENT_CHART if bundled else CHART),
    "--set",
    f"{values}admin.secretRef=example-admin-secret",
    "--set",
    f"{values}idp.enabled=false,{values}authReconcile.enabled=false,{values}tokenExchange.enabled=false",
  ]
  if bundled:
    command.extend(["--set", "tags.keycloak=true"])
  if clients is not None:
    command.extend(["--set-json", f"{values}authReconcile.adminApiClients={json.dumps(clients)}"])
  rendered = subprocess.run(command, check=True, text=True, capture_output=True).stdout
  manifests = [item for item in yaml.safe_load_all(rendered) if item]
  images = [container["image"] for item in manifests if item["kind"] == "Deployment" for container in item["spec"]["template"]["spec"]["containers"] if container["name"] == "keycloak"]
  assert images == ["quay.io/keycloak/keycloak:26.8.2"]
  jobs = [item for item in manifests if item["kind"] == "Job" and item["metadata"]["name"].endswith("-admin-api-scopes")]
  if clients == []:
    assert not jobs
    return
  assert len(jobs) == 1
  job = jobs[0]
  assert job["metadata"]["annotations"]["helm.sh/hook"] == "post-install,post-upgrade"
  assert job["metadata"]["annotations"]["argocd.argoproj.io/hook"] == "PostSync"
  container = job["spec"]["template"]["spec"]["containers"][0]
  assert container["command"] == ["python3", "/scripts/reconcile-admin-api.py"]
  env = {entry["name"]: entry for entry in container["env"]}
  assert json.loads(env["KEYCLOAK_ADMIN_API_CLIENTS"]["value"]) == (clients or ["caipe-platform"])
  assert env["KEYCLOAK_ADMIN_PASSWORD"]["valueFrom"]["secretKeyRef"]["name"] == "example-admin-secret"


def test_reconcile_only_assigns_the_exact_client_once(monkeypatch: pytest.MonkeyPatch) -> None:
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
      data = [{"id": "scope-id", "name": "kc-admin-api"}] if writes else []
    return io.BytesIO(json.dumps(data).encode())

  monkeypatch.setattr("urllib.request.urlopen", request)
  reconcile = runpy.run_path(str(RECONCILER))["reconcile"]
  for _ in range(2):
    reconcile("http://127.0.0.1:8080", "example", ["example+admin", "example+admin"], "test")
  assert writes == ["/admin/realms/example/clients/client-id/default-client-scopes/scope-id"]


def test_reconcile_skips_legacy_keycloak_without_scope(monkeypatch: pytest.MonkeyPatch) -> None:
  def request(req: Request, timeout: int) -> io.BytesIO:
    assert urlsplit(req.full_url).path == "/admin/realms/example/client-scopes"
    assert req.method == "GET"
    return io.BytesIO(b"[]")

  monkeypatch.setattr("urllib.request.urlopen", request)
  reconcile = runpy.run_path(str(RECONCILER))["reconcile"]
  reconcile("http://127.0.0.1:8080", "example", ["example-admin"], "test")
