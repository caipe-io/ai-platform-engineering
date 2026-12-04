"""eks_kubectl_execute accepts read-only kubectl commands and refuses target, credential and file overrides."""

import asyncio
import importlib.util
import json
from pathlib import Path
from types import ModuleType, SimpleNamespace

import pytest


SERVER_PATH = Path(__file__).parents[1] / "server.py"


def _load_server() -> ModuleType:
    spec = importlib.util.spec_from_file_location("mcp_aws_server_kubectl", SERVER_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def server(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> ModuleType:
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("PYTHON_DOTENV_DISABLED", "1")
    for name in (
        "AWS_ACCOUNT_LIST",
        "RESTRICT_KUBECTL_SECRETS",
        "RESTRICT_KUBECTL_PROXY",
        "RESTRICT_KUBECTL_EXEC",
        "RESTRICT_KUBECTL_ATTACH",
        "RESTRICT_KUBECTL_CP",
        "RESTRICT_KUBECTL_PORT_FORWARD",
    ):
        monkeypatch.delenv(name, raising=False)
    module = _load_server()
    module._kubectl_semaphore = asyncio.Semaphore(1)
    return module


@pytest.mark.parametrize(
    "command",
    [
        "get pods -n kube-system",
        "get pods --all-namespaces -o wide",
        "get pods -A -ojsonpath={.items[*].metadata.name}",
        "get deployments --namespace=example -l app=example --sort-by=.metadata.name",
        "describe node example-node",
        "logs example-pod -n example -c app --tail 100 --since=10m -p",
        "top pods -n example --containers",
        "events -n example --for pod/example-pod",
        "auth can-i list pods -n example",
        "rollout status deployment/example -n example",
        "explain secrets",
        "get configmaps -n secrets",
        "api-resources --namespaced",
    ],
)
def test_read_commands_are_allowed(server: ModuleType, command: str) -> None:
    assert server._parse_kubectl_command(command)[0] == command.split()[0]


@pytest.mark.parametrize(
    "command",
    [
        # API server, credential and impersonation overrides.
        "get pods --server https://example.invalid",
        "get pods --server=https://example.invalid --insecure-skip-tls-verify",
        "get pods -s https://example.invalid",
        "get pods -As https://example.invalid",
        "get pods --kubeconfig /tmp/example",
        "get pods --token example",
        "get pods --as system:admin",
        "get pods --as-group system:masters",
        "get pods --context other",
        "get pods --kuberc /tmp/example",
        "logs example-pod --insecure-skip-tls-verify-backend",
        # Verbose logging and local file reads or writes.
        "get pods -v=9",
        "get pods --log-file /tmp/example",
        "get -f /etc/passwd",
        "get -f https://example.invalid/manifest.yaml",
        "get -k /tmp/example",
        "get pods -o go-template-file=/etc/passwd",
        "get pods --output=jsonpath-file=/etc/passwd",
        # Raw API access and Secret reads in every spelling.
        "get --raw /api/v1/namespaces/default/secrets",
        "get secrets",
        "get -n kube-system secrets",
        "get secret/example -o jsonpath={.data}",
        "get pods,secrets",
        "get Secrets.v1",
        "describe secret example",
        # Mutating verbs, mutating subcommands, config, plugins and separators.
        "delete pod example",
        "apply -f manifest.yaml",
        "config set-credentials example --exec-command=/bin/sh",
        "config view --raw",
        "cluster-info dump --output-directory /tmp/example",
        "rollout restart deployment/example",
        "auth reconcile -f example.yaml",
        "example-plugin",
        "get pods -- --server=https://example.invalid",
        # Verbs that are opt-in and restricted by default.
        "exec example-pod -- id",
        "attach example-pod",
        "cp example-pod:/etc/passwd /tmp/passwd",
        "port-forward example-pod 8080:80",
        "proxy",
        # Malformed input.
        "get pods\n--server=https://example.invalid",
        "",
    ],
)
def test_unsafe_commands_are_refused(server: ModuleType, command: str) -> None:
    with pytest.raises(ValueError):
        server._parse_kubectl_command(command)


def test_opted_in_exec_still_refuses_target_overrides(server: ModuleType, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(server, "RESTRICT_KUBECTL_EXEC", False)

    assert server._parse_kubectl_command("exec -it example-pod -c app -- ls --server=x") == [
        "exec", "-it", "example-pod", "-c", "app", "--", "ls", "--server=x",
    ]
    for command in (
        "exec example-pod --server https://example.invalid -- id",
        "exec example-pod --kubeconfig=/tmp/example -- id",
        "exec -is https://example.invalid example-pod -- id",
        "exec example-pod --as system:admin -- id",
    ):
        with pytest.raises(ValueError):
            server._parse_kubectl_command(command)


def test_secret_reads_can_be_enabled(server: ModuleType, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(server, "RESTRICT_KUBECTL_SECRETS", False)
    assert server._parse_kubectl_command("get secrets -n example")[0] == "get"


@pytest.mark.parametrize(
    ("cluster_name", "profile", "region", "message"),
    [
        ("--endpoint-url=https://example.invalid", "", None, "cluster name"),
        ("example cluster", "", None, "cluster name"),
        ("example-cluster", "", "us-east-1 --debug", "region"),
        ("example-cluster", "unknown", None, "profile"),
    ],
)
def test_cluster_profile_and_region_are_validated_before_any_process(
    server: ModuleType, monkeypatch: pytest.MonkeyPatch, cluster_name: str, profile: str, region: str | None, message: str,
) -> None:
    def unexpected(*_args: object, **_kwargs: object) -> None:
        raise AssertionError("no process should start")

    monkeypatch.setattr(server, "_run_kubectl", unexpected)
    result = asyncio.run(server.eks_kubectl_execute(cluster_name, "get pods", profile, region))
    assert result.startswith("❌") and message in result


def test_kubectl_receives_parsed_arguments(server: ModuleType, monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[list[str]] = []

    def fake_run(argv: list[str], **_kwargs: object) -> SimpleNamespace:
        calls.append(argv)
        return SimpleNamespace(returncode=0, stdout=b"{}", stderr=b"")

    monkeypatch.setattr("subprocess.run", fake_run)
    result = asyncio.run(server.eks_kubectl_execute(
        "example-cluster", "get pods -l 'app in (example, other)'", "", "us-east-2",
    ))

    assert result.startswith("✅")
    assert calls[0][:5] == ["aws", "eks", "update-kubeconfig", "--name", "example-cluster"]
    assert calls[0][-2:] == ["--region", "us-east-2"]
    assert calls[1] == ["kubectl", "get", "pods", "-l", "app in (example, other)"]


def test_secret_data_is_redacted_before_truncation(server: ModuleType, monkeypatch: pytest.MonkeyPatch) -> None:
    secret = {"kind": "Secret", "data": {"token": "c2VjcmV0"}, "metadata": {"name": "x" * 200}}

    def fake_run(argv: list[str], **_kwargs: object) -> SimpleNamespace:
        stdout = json.dumps(secret).encode() if argv[0] == "kubectl" else b""
        return SimpleNamespace(returncode=0, stdout=stdout, stderr=b"")

    monkeypatch.setattr("subprocess.run", fake_run)
    monkeypatch.setattr(server, "MAX_OUTPUT_SIZE", 40)
    result = asyncio.run(server.eks_kubectl_execute("example-cluster", "get configmaps", "", None))
    assert "c2VjcmV0" not in result
