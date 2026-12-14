"""Render global.llmGateway into Dynamic Agents and the UI backend with real Helm."""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path
from typing import Any

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
UMBRELLA = ROOT / "charts/ai-platform-engineering"
CHARTS = {"dynamic-agents": UMBRELLA / "charts/dynamic-agents", "caipe-ui": UMBRELLA / "charts/caipe-ui"}
SWITCH = "LLM_GATEWAY_ENABLED"


@pytest.fixture(autouse=True)
def _require_helm() -> None:
    if shutil.which("helm") is None:
        pytest.skip("helm is required for LLM gateway chart tests")


# Values the umbrella chart normally supplies when a subchart renders standalone.
STANDALONE = ["global.image.tag=test", "global.agentgateway.enabled=false", "global.vpa.enabled=false",
              "oktaSync.enabled=false"]


def render(
    chart: Path, *settings: str, strings: tuple[str, ...] = (), extra: list[str] | None = None
) -> subprocess.CompletedProcess[str]:
    args = ["helm", "template", "example", str(chart), *(extra or [])]
    for value in [*STANDALONE, *settings]:
        args += ["--set", value]
    for value in strings:
        args += ["--set-string", value]
    return subprocess.run(args, capture_output=True, text=True, check=False)


def container(result: subprocess.CompletedProcess[str], workload: str) -> dict[str, Any]:
    assert result.returncode == 0, result.stderr
    for doc in yaml.safe_load_all(result.stdout):
        # --dependency-update prints progress lines before the manifests.
        if isinstance(doc, dict) and doc.get("kind") == "Deployment" and doc["metadata"]["name"].endswith(workload):
            return doc["spec"]["template"]["spec"]["containers"][0]
    raise AssertionError(f"no {workload} Deployment rendered")


def gateway_env(spec: dict[str, Any]) -> list[tuple[str, str]]:
    return [(e["name"], e.get("value")) for e in spec.get("env", []) if e["name"].startswith("LLM_GATEWAY_")]


def secret_refs(spec: dict[str, Any]) -> list[str]:
    return [ref["secretRef"]["name"] for ref in spec.get("envFrom", []) if "secretRef" in ref]


ENABLED = [
    "global.llmGateway.enabled=true",
    "global.llmGateway.baseUrl=https://gateway.example.com/v1",
    "global.llmGateway.auth=key",
    "global.llmGateway.audience=llm-gateway",
    "global.llmGateway.defaultTeam=platform",
    "global.llmGateway.adapter=none",
    "global.llmGateway.adminCredential.existingSecret=example-gateway-admin",
]


def test_subchart_helper_copies_match() -> None:
    copies = {(path / "templates/_llm-gateway.tpl").read_text() for path in CHARTS.values()}
    assert len(copies) == 1


@pytest.mark.parametrize("name", CHARTS)
def test_omitted_global_renders_one_explicit_false_switch(name: str) -> None:
    # The imported Secret could hold LLM_GATEWAY_ENABLED=true; the explicit env entry wins over envFrom.
    spec = container(render(CHARTS[name], "existingSecret=example-imported"), name)
    assert gateway_env(spec) == [(SWITCH, "false")]
    assert "example-imported" in secret_refs(spec)


def test_enabled_settings_reach_dynamic_agents_without_management_settings() -> None:
    spec = container(render(CHARTS["dynamic-agents"], *ENABLED), "dynamic-agents")
    assert dict(gateway_env(spec)) == {
        SWITCH: "true",
        "LLM_GATEWAY_BASE_URL": "https://gateway.example.com/v1",
        "LLM_GATEWAY_AUTH": "key",
        "LLM_GATEWAY_AUDIENCE": "llm-gateway",
        "LLM_GATEWAY_DEFAULT_TEAM": "platform",
    }
    assert "example-gateway-admin" not in secret_refs(spec)


def test_enabled_settings_reach_the_ui_backend_with_management_settings() -> None:
    spec = container(render(CHARTS["caipe-ui"], *ENABLED), "caipe-ui")
    assert dict(gateway_env(spec))["LLM_GATEWAY_ADAPTER"] == "none"
    assert dict(gateway_env(spec))[SWITCH] == "true"
    assert "example-gateway-admin" in secret_refs(spec)


@pytest.mark.parametrize("name", CHARTS)
@pytest.mark.parametrize(
    ("global_value", "local_value", "as_string"),
    [(None, "false", False), ("true", "true", False), ("true", "true", True), ("false", "false", True)],
)
def test_matching_local_switch_is_accepted_once(
    name: str, global_value: str | None, local_value: str, as_string: bool
) -> None:
    local = f"config.{SWITCH}={local_value}"
    settings = [f"global.llmGateway.enabled={global_value}"] if global_value else []
    result = render(CHARTS[name], *settings, *([] if as_string else [local]), strings=(local,) if as_string else ())
    env = gateway_env(container(result, name))
    assert [value for key, value in env if key == SWITCH] == [local_value]


@pytest.mark.parametrize("name", CHARTS)
@pytest.mark.parametrize(("global_value", "local_value"), [("true", "false"), ("false", "true"), (None, "true")])
def test_conflicting_local_switch_fails_the_render(name: str, global_value: str | None, local_value: str) -> None:
    settings = [f"config.{SWITCH}={local_value}"]
    if global_value:
        settings.append(f"global.llmGateway.enabled={global_value}")
    result = render(CHARTS[name], *settings)
    assert result.returncode != 0
    assert "conflicts with global.llmGateway.enabled" in result.stderr


def test_invalid_switch_fails_the_render() -> None:
    result = render(CHARTS["dynamic-agents"], "global.llmGateway.enabled=yes")
    assert result.returncode != 0
    assert "must be true or false" in result.stderr


def test_explicit_subchart_setting_keeps_precedence() -> None:
    local = "https://local-gateway.example.com/v1"
    result = render(CHARTS["dynamic-agents"], *ENABLED, f"config.LLM_GATEWAY_BASE_URL={local}")
    assert "LLM_GATEWAY_BASE_URL" not in dict(gateway_env(container(result, "dynamic-agents")))
    configmap = next(d for d in yaml.safe_load_all(result.stdout) if d and d["kind"] == "ConfigMap")
    assert configmap["data"]["LLM_GATEWAY_BASE_URL"] == local


def test_umbrella_renders_one_switch_into_both_workloads() -> None:
    result = render(
        UMBRELLA,
        *ENABLED,
        "tags.dynamic-agents=true",
        "tags.caipe-ui=true",
        extra=["--dependency-update"],
    )
    for name in CHARTS:
        env = gateway_env(container(result, name))
        assert [value for key, value in env if key == SWITCH] == ["true"]
