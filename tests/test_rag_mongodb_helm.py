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
  assert environment["RAG_INITIALIZE_MONGODB"]["value"] == "false"
  assert "REDIS_URL" not in environment
  assert "RAG_LEGACY_REDIS_URL" not in environment
  assert "RAG_REDIS_MIGRATION_ENABLED" not in environment
  assert any(volume.get("configMap", {}).get("name") == "example-ca" for volume in pod["volumes"])


@pytest.mark.parametrize("chart", ["rag-server", "rag-ingestors", "agent-ontology"])
def test_rag_mongodb_missing_secret_fails_closed(chart: str) -> None:
  result = render(chart, configured=False)
  assert result.returncode != 0
  assert "global.rag.mongodb.existingSecret" in result.stderr


@pytest.mark.parametrize("chart", ["rag-server", "rag-ingestors", "agent-ontology"])
def test_rag_maintenance_pauses_writes(chart: str) -> None:
  result = render(chart, configured=True, values=("global.rag.writesPaused=true", "global.rag.mongodb.initialize=true"))
  assert result.returncode == 0, result.stderr
  deployment = next(document for document in yaml.safe_load_all(result.stdout) if document and document["kind"] == "Deployment")
  environment = {item["name"]: item for item in deployment["spec"]["template"]["spec"]["containers"][0]["env"]}
  assert environment["RAG_WRITES_PAUSED"]["value"] == "true"
  assert environment["RAG_INITIALIZE_MONGODB"]["value"] == "true"


@pytest.mark.parametrize("legacy", ["global.rag.redis.host=rag-redis", "global.rag.redisMigration.enabled=true"])
def test_rejects_legacy_storage_values_before_rendering(legacy: str) -> None:
  result = render("rag-server", configured=True, values=(legacy,))
  assert result.returncode != 0
  assert "verify the migration on 1.6.x" in result.stderr
