"""RAG uses the selected shared database without requiring a local provider."""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess

import pytest

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture
def compose_project(tmp_path: Path) -> Path:
  (tmp_path / ".env").write_text("", encoding="utf-8")
  return tmp_path


@pytest.mark.parametrize("filename", ["docker-compose.yaml", "docker-compose.dev.yaml"])
@pytest.mark.parametrize("provider", ["caipe-mongodb", "caipe-documentdb", None])
def test_rag_database_provider_selection(filename: str, provider: str | None, compose_project: Path) -> None:
  uri = "mongodb://example-mongodb:27017/example"
  if provider == "caipe-documentdb":
    uri = "mongodb://test-user:test-password@caipe-documentdb:10260/example?tls=true&tlsAllowInvalidCertificates=true&retryWrites=false&directConnection=true"
  command = ["docker", "compose", "--project-directory", str(compose_project), "-f", str(ROOT / filename), "--env-file", str(ROOT / ".env.example"), "--profile", "rag"]
  if provider:
    command.extend(["--profile", provider])
  result = subprocess.run(
    [*command, "config", "--format", "json"], cwd=ROOT,
    env={**os.environ, "COMPOSE_PROFILES": "", "MONGODB_URI": uri},
    text=True, capture_output=True, check=False,
  )
  assert result.returncode == 0, result.stderr
  config = json.loads(result.stdout)
  services = config["services"]
  assert services["rag-server"]["environment"]["MONGODB_URI"] == uri
  assert "caipe-redis" not in services
  assert "rag-redis" not in services
  assert "rag_redis_data" not in config.get("volumes", {})
  assert "REDIS_URL" not in services["rag-server"]["environment"]
  assert ("caipe-mongodb" in services) == (provider == "caipe-mongodb")
  assert ("caipe-documentdb" in services) == (provider == "caipe-documentdb")


@pytest.mark.parametrize("filename", ["docker-compose.yaml", "docker-compose.dev.yaml"])
def test_every_ingestor_receives_shared_database_configuration(filename: str, compose_project: Path) -> None:
  result = subprocess.run(
    ["docker", "compose", "--project-directory", str(compose_project), "-f", str(ROOT / filename), "--env-file", str(ROOT / ".env.example"), "--profile", "*", "config", "--format", "json"],
    cwd=ROOT, env={**os.environ, "COMPOSE_PROFILES": "", "MONGODB_URI": "mongodb://example-mongodb:27017/example"},
    text=True, capture_output=True, check=False,
  )
  assert result.returncode == 0, result.stderr
  ingestors = [service for service in json.loads(result.stdout)["services"].values() if "INGESTOR_TYPE" in service.get("environment", {})]
  assert ingestors
  for service in ingestors:
    assert service["environment"]["MONGODB_URI"] == "mongodb://example-mongodb:27017/example"
    assert service["environment"]["MONGODB_DATABASE"]
    assert service["environment"]["RAG_INITIALIZE_MONGODB"] == "true"


@pytest.mark.parametrize("filename", ["docker-compose.yaml", "docker-compose.dev.yaml"])
def test_compose_pause_controls_all_rag_writers(filename: str, compose_project: Path) -> None:
  result = subprocess.run(
    [
      "docker", "compose", "--project-directory", str(compose_project),
      "-f", str(ROOT / filename), "--env-file", str(compose_project / ".env"),
      "--profile", "rag", "--profile", "graph_rag", "--profile", "web_ingestor",
      "config", "--format", "json",
    ],
    cwd=ROOT,
    env={**os.environ, "COMPOSE_PROFILES": "", "RAG_WRITES_PAUSED": "true", "NEXTAUTH_SECRET": "example"},
    text=True, capture_output=True, check=False,
  )
  assert result.returncode == 0, result.stderr
  services = json.loads(result.stdout)["services"]
  writers = [services["rag-server"], services["agent_ontology"], services["web_ingestor"]]
  for writer in writers:
    assert writer["environment"]["RAG_INITIALIZE_MONGODB"] == "false"
    assert writer["environment"]["RAG_WRITES_PAUSED"] == "true"
    assert "RAG_REDIS_MIGRATION_ENABLED" not in writer["environment"]
    assert "RAG_LEGACY_REDIS_URL" not in writer["environment"]


@pytest.mark.parametrize("filename", ["docker-compose.yaml", "docker-compose.dev.yaml"])
def test_platform_cache_is_independent_of_rag_storage(filename: str, compose_project: Path) -> None:
  cache_url = "redis://example-cache:6379/0"
  result = subprocess.run(
    [
      "docker", "compose", "--project-directory", str(compose_project),
      "-f", str(ROOT / filename), "--env-file", str(ROOT / ".env.example"),
      "--profile", "*", "config", "--format", "json",
    ],
    cwd=ROOT,
    env={**os.environ, "COMPOSE_PROFILES": "", "CAIPE_CACHE_REDIS_URL": cache_url, "CAIPE_CACHE_REDIS_PORT": "6380"},
    text=True, capture_output=True, check=True,
  )
  config = json.loads(result.stdout)
  services = config["services"]
  assert "rag-redis" not in services
  assert "rag_redis_data" not in config["volumes"]
  cache_port = services["caipe-redis"]["ports"][0]
  assert cache_port["host_ip"] == "127.0.0.1"
  assert cache_port["target"] == 6379
  assert cache_port["published"] == "6380"
  assert services["langfuse-redis"]["ports"][0]["published"] == "6379"
  assert any(mount.get("source") == "caipe_cache_data" for mount in services["caipe-redis"]["volumes"])
  consumers = ["slack-bot", "webex-bot", "caipe-ui"]
  if filename == "docker-compose.dev.yaml":
    consumers.append("caipe-ui-prod")
  for name in consumers:
    assert services[name]["environment"]["CAIPE_CACHE_REDIS_URL"] == cache_url
  for name in ("rag-server", "agent_ontology", "web_ingestor"):
    assert services[name]["environment"]["MONGODB_URI"].startswith("mongodb")
    assert "caipe-redis" not in services[name].get("depends_on", {})
