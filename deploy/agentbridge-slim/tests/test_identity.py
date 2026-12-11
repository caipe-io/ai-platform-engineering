import base64
import stat

import pytest

from identity import COORDINATOR, IdentityError, did_for_key, generate_key, key_path, load_key
from provision_identity import main as provision_main

# RFC 8032 test 1 secret key, and its well-known did:key.
RFC8032_SEED = base64.b64encode(bytes.fromhex(
    "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")).decode()
RFC8032_DID = "did:key:z6MktwupdmLXVVqTzCw4i46r4uGyosGXRnR3XjN4Zq7oMMsw"  # gitleaks:allow - RFC 8032 test vector public key, not a secret


def test_derives_the_standard_ed25519_did_key() -> None:
    assert did_for_key(RFC8032_SEED) == RFC8032_DID


def test_generated_keys_are_distinct_and_valid() -> None:
    first, second = generate_key(), generate_key()
    assert first != second
    assert did_for_key(first).startswith("did:key:z6Mk")


@pytest.mark.parametrize("name", ["../coordinator", "a2a-remote-x/../../etc", "dynamic-agent", "A2A-REMOTE-X", ""])
def test_refuses_names_outside_the_agent_id_grammar(tmp_path, name) -> None:
    with pytest.raises(IdentityError):
        key_path(tmp_path, name)


@pytest.mark.parametrize("content", ["", "not base64!", base64.b64encode(b"short").decode()])
def test_rejects_malformed_key_files_without_echoing_them(tmp_path, content) -> None:
    (tmp_path / "a2a-remote-example.key").write_text(content)
    with pytest.raises(IdentityError) as error:
        load_key(tmp_path, "a2a-remote-example")
    assert content not in str(error.value) or not content


def test_missing_key_is_an_identity_error(tmp_path) -> None:
    with pytest.raises(IdentityError):
        load_key(tmp_path, COORDINATOR)


def test_provision_writes_a_private_key_and_prints_only_the_binding(tmp_path, capsys) -> None:
    cid = "baeareiexampleexampleexample"
    assert provision_main(["--keys-dir", str(tmp_path), "--cid", cid, "a2a-remote-example"]) == 0
    binding = capsys.readouterr().out
    key_file = tmp_path / "a2a-remote-example.key"
    key = key_file.read_text()
    assert stat.S_IMODE(key_file.stat().st_mode) == 0o600
    assert not key.endswith("\n")
    assert key not in binding
    assert f'"did": "{did_for_key(key)}"' in binding
    assert f'"cid": "{cid}"' in binding


def test_provision_refuses_to_overwrite_without_rotate(tmp_path, capsys) -> None:
    args = ["--keys-dir", str(tmp_path), COORDINATOR]
    assert provision_main(args) == 0
    first = (tmp_path / "coordinator.key").read_text()
    assert provision_main(args) == 1
    assert (tmp_path / "coordinator.key").read_text() == first
    assert provision_main([*args, "--rotate"]) == 0
    assert (tmp_path / "coordinator.key").read_text() != first


def test_provision_requires_a_cid_for_teammates(tmp_path) -> None:
    with pytest.raises(SystemExit):
        provision_main(["--keys-dir", str(tmp_path), "a2a-remote-example"])
