"""Exercise the chart wiring and the exact Admin API scope reconciler."""

import io
import json
from pathlib import Path
import re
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


REPO = PARENT_CHART.parents[1]
COMPOSE_FILES = ["docker-compose.yaml", "docker-compose.dev.yaml"]


@pytest.mark.parametrize("compose_file", [*COMPOSE_FILES, "docker-compose.caipe-oss.yaml", "deploy/keycloak/docker-compose.yml"])
def test_compose_keycloak_images_match_the_chart(compose_file: str) -> None:
  chart_image = yaml.safe_load((CHART / "values.yaml").read_text())["image"]
  expected = f"{chart_image['repository']}:{chart_image['tag']}"
  images = set(re.findall(rf"^\s*image:\s*[\"']?({re.escape(chart_image['repository'])}:[^\s\"']+)", (REPO / compose_file).read_text(), re.MULTILINE))
  assert images == {expected}


@pytest.mark.parametrize("compose_file", COMPOSE_FILES)
def test_compose_keycloak_init_reconciles_the_admin_api_scope(compose_file: str) -> None:
  init = yaml.safe_load((REPO / compose_file).read_text())["services"]["keycloak-init"]
  assert init["entrypoint"][-1].endswith("&& python3 /scripts/reconcile-admin-api.py")
  assert any(volume.startswith(f"./{RECONCILER.relative_to(REPO)}:/scripts/reconcile-admin-api.py") for volume in init["volumes"])
  assert init["environment"]["KC_URL"] == "http://localhost:7080"
  assert "caipe-platform" in json.loads(init["environment"]["KEYCLOAK_ADMIN_API_CLIENTS"])


@pytest.mark.parametrize(("compose_file", "service"), [("docker-compose.yaml", "caipe-ui"), ("docker-compose.dev.yaml", "caipe-ui"), ("docker-compose.dev.yaml", "caipe-ui-prod")])
def test_compose_ui_waits_for_the_admin_api_scope(compose_file: str, service: str) -> None:
  dependency = yaml.safe_load((REPO / compose_file).read_text())["services"][service]["depends_on"]["keycloak-init"]
  assert dependency == {"condition": "service_completed_successfully", "required": False}


@pytest.mark.parametrize("compose_file", [*COMPOSE_FILES, "deploy/keycloak/docker-compose.yml"])
def test_compose_reconciles_configured_admin_client(compose_file: str, monkeypatch: pytest.MonkeyPatch) -> None:
  path = REPO / compose_file
  services = yaml.safe_load(path.read_text())["services"]
  init = services["keycloak-init"]
  script = next(volume.split(":")[0] for volume in init["volumes"] if ":/scripts/reconcile-admin-api.py:ro" in volume)
  assert (path.parent / script).resolve() == RECONCILER
  assert "/scripts/reconcile-admin-api.py" in init["entrypoint"][-1]
  assert init["environment"]["KEYCLOAK_ADMIN_CLIENT_ID"] == "${KEYCLOAK_ADMIN_CLIENT_ID:-caipe-platform}"
  if compose_file in COMPOSE_FILES:
    for name in ("caipe-ui", "caipe-ui-prod"):
      if name in services:
        secret = init["environment"]["KEYCLOAK_ADMIN_CLIENT_SECRET"]
        assert f"KEYCLOAK_ADMIN_CLIENT_SECRET={secret}" in services[name]["environment"]
  else:
    assert "KEYCLOAK_ADMIN_CLIENT_SECRET" not in init["environment"]
    monkeypatch.delenv("KEYCLOAK_ADMIN_CLIENT_SECRET", raising=False)
  for key, value in init["environment"].items():
    monkeypatch.setenv(key, value)
  monkeypatch.setenv("KEYCLOAK_ADMIN_CLIENT_ID", " example-admin ")
  main = runpy.run_path(str(RECONCILER))["main"]
  clients: list[str] = []
  monkeypatch.setitem(main.__globals__, "get_admin_token", lambda *_: "test")
  monkeypatch.setitem(main.__globals__, "reconcile", lambda base, realm, ids, token, optional_client: clients.extend(ids))
  main()
  assert clients == ["caipe-platform", "example-admin"]
  if compose_file in COMPOSE_FILES:
    for secret in ("", "   "):
      clients.clear()
      monkeypatch.setenv("KEYCLOAK_ADMIN_CLIENT_SECRET", secret)
      main()
      assert clients == ["caipe-platform"]
    monkeypatch.setenv("KEYCLOAK_ADMIN_CLIENT_SECRET", "test-secret")
  clients.clear()
  monkeypatch.setenv("KEYCLOAK_ADMIN_CLIENT_ID", "   ")
  main()
  assert clients == ["caipe-platform"]


@pytest.mark.parametrize(("exists", "shared"), [(True, False), (False, False), (False, True), (True, True)])
def test_webex_client_scope(exists: bool, shared: bool, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]) -> None:
  writes = []
  lookups = []

  def request(req: Request, timeout: int) -> io.BytesIO:
    url = urlsplit(req.full_url)
    if req.method == "PUT":
      writes.append(url.path.split("/")[-3])
      return io.BytesIO()
    if url.path.endswith("/client-scopes"):
      data = [{"id": "scope", "name": "kc-admin-api"}]
    elif url.path.endswith("/clients"):
      name = parse_qs(url.query)["clientId"][0]
      lookups.append(name)
      data = [{"id": name, "clientId": name}] if name == "primary" or exists else []
    else:
      assert url.path.endswith("/default-client-scopes")
      data = []
    return io.BytesIO(json.dumps(data).encode())

  monkeypatch.setattr("urllib.request.urlopen", request)
  reconcile = runpy.run_path(str(RECONCILER))["reconcile"]
  required = ["primary", "secondary"] if shared else ["primary"]
  args = ("http://localhost", "example", required, "test", "secondary")
  if shared and not exists:
    with pytest.raises(SystemExit, match="Expected exactly one client matching 'secondary'"):
      reconcile(*args)
  else:
    reconcile(*args)
    assert writes == (["primary", "secondary"] if exists else ["primary"])
    assert ("WARNING" in capsys.readouterr().out) == (not exists)
  assert lookups == ["primary", "secondary"]


@pytest.mark.parametrize(("secret", "expected"), [("test-secret", "example-bot"), ("  ", "")])
def test_dev_compose_passes_webex_client(secret: str, expected: str, monkeypatch: pytest.MonkeyPatch) -> None:
  services = yaml.safe_load((REPO / "docker-compose.dev.yaml").read_text())["services"]
  env = services["keycloak-init"]["environment"]
  for key in ("KEYCLOAK_WEBEX_BOT_ADMIN_CLIENT_ID", "KEYCLOAK_WEBEX_BOT_ADMIN_CLIENT_SECRET"):
    assert f"{key}={env[key]}" in services["webex-bot"]["environment"]
  for key, value in env.items():
    monkeypatch.setenv(key, value)
  monkeypatch.setenv("KEYCLOAK_WEBEX_BOT_ADMIN_CLIENT_ID", "example-bot")
  monkeypatch.setenv("KEYCLOAK_WEBEX_BOT_ADMIN_CLIENT_SECRET", secret)
  main = runpy.run_path(str(RECONCILER))["main"]
  clients: list[str] = []
  monkeypatch.setitem(main.__globals__, "get_admin_token", lambda *_: "test")
  monkeypatch.setitem(main.__globals__, "reconcile", lambda base, realm, ids, token, optional_client: clients.append(optional_client))
  main()
  assert clients == [expected]
