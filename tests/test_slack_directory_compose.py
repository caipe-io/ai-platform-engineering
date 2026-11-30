"""Slack provider secrets belong to provider consumers in both Compose files."""

import json
import os
from pathlib import Path
import subprocess

import pytest


ROOT = Path(__file__).resolve().parents[1]
PROVIDER_CREDENTIALS = (
    "SLACK_BOT_TOKEN",
    "SLACK_APP_TOKEN",
    "SLACK_SIGNING_SECRET",
    "SLACK_INTEGRATION_BOT_TOKEN",
    "SLACK_INTEGRATION_APP_TOKEN",
    "SLACK_INTEGRATION_SIGNING_SECRET",
)


@pytest.mark.parametrize("filename", ["docker-compose.yaml", "docker-compose.dev.yaml"])
def test_ui_does_not_receive_slack_provider_credentials(filename: str, tmp_path: Path) -> None:
    (tmp_path / ".env").write_text(
        "".join(f"{name}=example-credential\n" for name in PROVIDER_CREDENTIALS),
        encoding="utf-8",
    )
    result = subprocess.run(
        [
            "docker", "compose", "--project-directory", str(tmp_path),
            "-f", str(ROOT / filename), "--env-file", str(ROOT / ".env.example"),
            "--profile", "*", "config", "--format", "json",
        ],
        cwd=ROOT,
        env={
            **os.environ,
            **dict.fromkeys(PROVIDER_CREDENTIALS, "example-credential"),
            "OIDC_ISSUER": "https://identity.example.test/realms/example",
            "SLACK_ADMIN_JWT_ISSUER": "",
            "NEXTAUTH_SECRET": "example-secret",
        },
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    services = json.loads(result.stdout)["services"]
    ui_services = [services[name] for name in ("caipe-ui", "caipe-ui-prod") if name in services]
    assert ui_services
    for service in ui_services:
        assert all(not service["environment"].get(name) for name in PROVIDER_CREDENTIALS)
    slack_environment = services["slack-bot"]["environment"]
    assert slack_environment["SLACK_BOT_TOKEN"] == "example-credential"
    assert slack_environment["SLACK_ADMIN_JWT_ISSUER"] == "https://identity.example.test/realms/example"
