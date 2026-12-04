"""aws_cli_execute applies jq_filter to a mocked AWS CLI response."""

import asyncio
import importlib.util
import shutil
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import AsyncMock

import pytest


SERVER_PATH = Path(__file__).parents[1] / "server.py"

pytestmark = pytest.mark.skipif(shutil.which("jq") is None, reason="jq is not installed")


def _load_server() -> ModuleType:
    spec = importlib.util.spec_from_file_location("mcp_aws_server_jq", SERVER_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def server(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> ModuleType:
    fake_bin = tmp_path / "bin"
    fake_bin.mkdir()
    fake_aws = fake_bin / "aws"
    fake_aws.write_text(
        "#!/bin/sh\n"
        "echo '{\"UserId\":\"EXAMPLE\",\"Account\":\"123456789012\","
        "\"Arn\":\"arn:aws:iam::123456789012:user/test-user\"}'\n",
        encoding="utf-8",
    )
    fake_aws.chmod(0o755)
    monkeypatch.setenv("PATH", f"{fake_bin}:{Path(shutil.which('jq') or '').parent}")
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("PYTHON_DOTENV_DISABLED", "1")
    monkeypatch.delenv("AWS_ACCOUNT_LIST", raising=False)
    module = _load_server()
    # main() normally creates this before serving requests.
    module._aws_cli_semaphore = asyncio.Semaphore(1)
    return module


def test_jq_filter_selects_field_from_cli_output(server: ModuleType) -> None:
    result = asyncio.run(
        server.aws_cli_execute(command="sts get-caller-identity", profile="", jq_filter=".Account")
    )

    assert result.strip() == '"123456789012"'


def test_invalid_jq_filter_reports_raw_output(server: ModuleType) -> None:
    result = asyncio.run(
        server.aws_cli_execute(command="sts get-caller-identity", profile="", jq_filter=".[")
    )

    assert result.startswith("⚠️ jq filter failed")
    assert "123456789012" in result


def test_aws_cli_passes_quoted_values_and_options_as_arguments(server: ModuleType, monkeypatch: pytest.MonkeyPatch) -> None:
    run = AsyncMock(return_value=SimpleNamespace(communicate=AsyncMock(return_value=(b"{}", b"")), returncode=0))
    monkeypatch.setattr(server.asyncio, "create_subprocess_exec", run)
    monkeypatch.setattr(server, "_get_configured_profiles", lambda: ["example profile"])

    assert asyncio.run(server.aws_cli_execute(
        command='ec2 describe-instances --filters "Name=tag:Name,Values=example instance"',
        profile="example profile", region="us-east-2",
    )) == "{}"
    assert run.await_args.args == (
        "aws", "--profile=example profile", "ec2", "describe-instances", "--filters",
        "Name=tag:Name,Values=example instance", "--region=us-east-2", "--output", "json",
    )


def test_aws_cli_rejects_multiline_input_before_process_start(server: ModuleType, monkeypatch: pytest.MonkeyPatch) -> None:
    run = AsyncMock()
    monkeypatch.setattr(server.asyncio, "create_subprocess_exec", run)
    result = asyncio.run(server.aws_cli_execute(command="sts get-caller-identity\n", profile=""))
    assert "single line" in result
    run.assert_not_awaited()


@pytest.mark.parametrize(
    "command",
    [
        "s3 sync",
        "s3 rm",
        "s3api get-object",
        "configure list",
        "--region us-east-2 ec2 describe-instances",
        "ec2 describe-instances --endpoint-url https://example.test",
        "ec2 describe-instances --end=https://example.test",
        "ec2 describe-instances --profile=example",
        "ec2 describe-instances --cli-input-json=file://example.json",
        "ec2 describe-instances --filters Name=example,Values@=file://example.txt",
        "ec2 describe-instances --region=example.test",
    ],
)
def test_aws_cli_rejects_commands_outside_inventory_policy(
    server: ModuleType, monkeypatch: pytest.MonkeyPatch, command: str,
) -> None:
    run = AsyncMock()
    monkeypatch.setattr(server.asyncio, "create_subprocess_exec", run)

    result = asyncio.run(server.aws_cli_execute(command=command, profile=""))

    assert "validation failed" in result
    run.assert_not_awaited()


@pytest.mark.parametrize(("configured", "profile"), [([], "unknown"), (["example"], ""), (["example"], "unknown")])
def test_aws_cli_requires_allowed_profile(
    server: ModuleType, monkeypatch: pytest.MonkeyPatch, configured: list[str], profile: str,
) -> None:
    run = AsyncMock()
    monkeypatch.setattr(server.asyncio, "create_subprocess_exec", run)
    monkeypatch.setattr(server, "_get_configured_profiles", lambda: configured)

    result = asyncio.run(server.aws_cli_execute(command="sts get-caller-identity", profile=profile))

    assert "configured AWS profile" in result
    run.assert_not_awaited()


def test_jq_has_no_inherited_environment(server: ModuleType, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("EXAMPLE_ENV", "example-value")
    result = asyncio.run(server.aws_cli_execute(command="sts get-caller-identity", profile="", jq_filter="env"))
    assert result.strip() == "{}"
