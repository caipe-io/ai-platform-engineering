"""RAG consumers require an explicit application database Secret reference."""
from pathlib import Path
import subprocess

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]


def render(chart: str, *, configured: bool, values: tuple[str, ...] = ()) -> subprocess.CompletedProcess[str]:
  command = ["helm", "template", "example", str(ROOT / "charts/rag-stack/charts" / chart), "--set", "global.image.tag=test"]
  if chart == "rag-ingestors":
    command.extend(["--set", "ingestors[0].name=example", "--set", "ingestors[0].type=webloader"])
  if configured:
    command.extend(["--set", "global.rag.mongodb.existingSecret=example-mongodb", "--set", "global.rag.mongodb.caConfigMap=example-ca"])
  for value in values:
    command.extend(["--set", value])
  return subprocess.run(command, capture_output=True, text=True, check=False)


@pytest.mark.parametrize("chart", ["rag-server", "rag-ingestors", "agent-ontology"])
def test_rag_mongodb_secret_and_ca_contract(chart: str) -> None:
  result = render(chart, configured=True)
  assert result.returncode == 0, result.stderr
  deployment = next(document for document in yaml.safe_load_all(result.stdout) if document and document["kind"] == "Deployment")
  pod = deployment["spec"]["template"]["spec"]
  container = pod["containers"][0]
  environment = {item["name"]: item for item in container["env"]}
  assert environment["MONGODB_URI"]["valueFrom"]["secretKeyRef"] == {"name": "example-mongodb", "key": "MONGODB_URI"}
  assert environment["MONGODB_TLS_CA_FILE"]["value"] == "/etc/rag-mongodb-ca/ca.pem"
  assert "REDIS_URL" not in environment
  assert "RAG_LEGACY_REDIS_URL" not in environment
  assert environment["RAG_REDIS_MIGRATION_ENABLED"]["value"] == "false"
  assert any(volume.get("configMap", {}).get("name") == "example-ca" for volume in pod["volumes"])


@pytest.mark.parametrize("chart", ["rag-server", "rag-ingestors", "agent-ontology"])
def test_rag_mongodb_missing_secret_fails_closed(chart: str) -> None:
  result = render(chart, configured=False)
  assert result.returncode != 0
  assert "global.rag.mongodb.existingSecret" in result.stderr


@pytest.mark.parametrize("chart", ["rag-server", "rag-ingestors", "agent-ontology"])
@pytest.mark.parametrize("secret", ["", "example-legacy-redis"])
def test_redis_migration_credentials_reach_only_rag_server(chart: str, secret: str) -> None:
  values = (
    "global.rag.redisMigration.enabled=true",
    f"global.rag.redisMigration.existingSecret={secret}",
    "global.rag.redisMigration.uriKey=EXAMPLE_REDIS_URI",
    "global.rag.writesPaused=true",
  )
  result = render(chart, configured=True, values=values)
  assert result.returncode == 0, result.stderr
  deployment = next(document for document in yaml.safe_load_all(result.stdout) if document and document["kind"] == "Deployment")
  container = deployment["spec"]["template"]["spec"]["containers"][0]
  environment = {item["name"]: item for item in container["env"]}
  assert environment["RAG_WRITES_PAUSED"]["value"] == "true"
  assert environment["RAG_REDIS_MIGRATION_ENABLED"]["value"] == "true"
  if chart != "rag-server":
    assert "RAG_LEGACY_REDIS_URL" not in environment
    return
  legacy_redis = environment["RAG_LEGACY_REDIS_URL"]
  if secret:
    assert legacy_redis["valueFrom"]["secretKeyRef"] == {"name": secret, "key": "EXAMPLE_REDIS_URI"}
  else:
    assert legacy_redis["value"] == "redis://rag-redis:6379/0"
