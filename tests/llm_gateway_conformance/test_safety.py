"""Offline checks for the gateway operator helpers."""

import time
from dataclasses import replace

import httpx
import pytest

from . import test_key_mode
from .gateway import PREFIX, GatewayProfile
from .harness.provision_litellm import assignment


@pytest.mark.parametrize("value", ["$(id)", "x; echo unexpected", "x\nOTHER=1", "x\rOTHER=1", ""])
def test_key_output_rejects_non_tokens(value: str) -> None:
    with pytest.raises(ValueError):
        assignment("KEY", value)


def test_key_is_literal_and_private(monkeypatch: pytest.MonkeyPatch) -> None:
    key = "example-token_01=="
    monkeypatch.setenv(PREFIX + "KEY", key)
    assert assignment("KEY", key) == f"{PREFIX}KEY={key}"
    assert key not in repr(GatewayProfile.from_env())


@pytest.mark.parametrize("url", ["https://user:pass@example.test", "https://example.test/?key=private", "https://example.test/#private"])
def test_rejects_credentials_in_report_url(monkeypatch: pytest.MonkeyPatch, url: str) -> None:
    monkeypatch.setenv(PREFIX + "BASE_URL", url)
    with pytest.raises(ValueError, match="gateway URL"):
        GatewayProfile.from_env()


def test_zero_grace_checks_immediately(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(test_key_mode.time, "sleep", lambda _: pytest.fail("unexpected wait"))
    profile = replace(GatewayProfile.from_env(), key="example", limit_store_down_at=time.time() - 1, limit_store_grace_seconds=0)
    codes = iter([503, 503, 503, 503, 200, 503])
    transport = httpx.MockTransport(lambda _: httpx.Response(next(codes)))
    with httpx.Client(transport=transport, base_url="https://example.test") as client:
        test_key_mode.test_limit_store_down_fails_closed(client, profile, lambda *_: None)
        with pytest.raises(AssertionError, match="admitted"):
            test_key_mode.test_limit_store_down_fails_closed(client, profile, lambda *_: None)
        with pytest.raises(AssertionError, match="past epoch"):
            test_key_mode.test_limit_store_down_fails_closed(client, replace(profile, limit_store_down_at=time.time() + 600), lambda *_: None)
