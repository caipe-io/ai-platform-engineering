import json
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[1]
INIT_IDP = (
    REPO_ROOT / "charts" / "ai-platform-engineering" / "charts" / "keycloak" / "scripts" / "init-idp.sh"
)
REALM_CONFIG = REPO_ROOT / "deploy" / "keycloak" / "realm-config.example.json"
CHART_REALM_CONFIG = (
    REPO_ROOT / "charts" / "ai-platform-engineering" / "charts" / "keycloak" / "realm-config.json"
)


def test_init_idp_emits_imported_idp_groups_to_caipe_ui() -> None:
    script = INIT_IDP.read_text()

    assert "idp-groups-to-groups" in script
    assert '"syncMode": "FORCE"' in script
    assert '"user.attribute":"idp_groups"' in script
    assert '"claim.name":"groups"' in script
    assert '"multivalued":"true"' in script
    assert '"userinfo.token.claim":"true"' in script
    assert '"id.token.claim":"true"' in script
    assert '"access.token.claim":"false"' in script


def _assert_caipe_ui_groups_mapper(path: Path) -> None:
    realm = json.loads(path.read_text())
    caipe_ui = next(client for client in realm["clients"] if client["clientId"] == "caipe-ui")
    mapper = next(
        protocol_mapper
        for protocol_mapper in caipe_ui["protocolMappers"]
        if protocol_mapper["name"] == "idp-groups-to-groups"
    )

    assert mapper["protocolMapper"] == "oidc-usermodel-attribute-mapper"
    assert mapper["config"]["user.attribute"] == "idp_groups"
    assert mapper["config"]["claim.name"] == "groups"
    assert mapper["config"]["multivalued"] == "true"
    assert mapper["config"]["userinfo.token.claim"] == "true"
    assert mapper["config"]["id.token.claim"] == "true"
    assert mapper["config"]["access.token.claim"] == "false"


def test_realm_config_has_caipe_ui_groups_mapper() -> None:
    _assert_caipe_ui_groups_mapper(CHART_REALM_CONFIG)


def test_caipe_ui_client_supports_slack_bot_admin_client_credentials() -> None:
    realm = json.loads(CHART_REALM_CONFIG.read_text())
    caipe_ui = next(client for client in realm["clients"] if client["clientId"] == "caipe-ui")

    assert caipe_ui["serviceAccountsEnabled"] is True
    mapper = next(
        protocol_mapper
        for protocol_mapper in caipe_ui["protocolMappers"]
        if protocol_mapper["name"] == "slack-bot-admin-audience"
    )
    assert mapper["protocolMapper"] == "oidc-audience-mapper"
    assert mapper["config"]["included.custom.audience"] == "caipe-slack-bot-admin"
    assert mapper["config"]["access.token.claim"] == "true"


def test_init_idp_enables_caipe_ui_client_credentials_for_slack_bot_admin() -> None:
    script = INIT_IDP.read_text()

    assert "_ensure_caipe_ui_slack_admin_client_credentials" in script
    assert 'client["serviceAccountsEnabled"] = True' in script
    assert "slack-bot-admin-audience" in script
    assert "caipe-slack-bot-admin" in script


def _assert_shared_groups_scope_excludes_access_token(path: Path) -> None:
    realm = json.loads(path.read_text())
    groups_scope = next(scope for scope in realm["clientScopes"] if scope["name"] == "groups")
    mapper = next(
        protocol_mapper
        for protocol_mapper in groups_scope["protocolMappers"]
        if protocol_mapper["name"] == "idp-groups"
    )

    assert mapper["config"]["userinfo.token.claim"] == "true"
    assert mapper["config"]["id.token.claim"] == "true"
    assert mapper["config"]["access.token.claim"] == "false"
    assert mapper["config"].get("introspection.token.claim", "false") == "false"


def test_shared_groups_scope_keeps_large_idp_groups_out_of_access_tokens() -> None:
    _assert_shared_groups_scope_excludes_access_token(REALM_CONFIG)
    _assert_shared_groups_scope_excludes_access_token(CHART_REALM_CONFIG)


INIT_TOKEN_EXCHANGE = INIT_IDP.parent / "init-token-exchange.sh"


def _assert_obo_groups_scope_is_optional_on_platform(path: Path) -> None:
    realm = json.loads(path.read_text())
    scope = next(scope for scope in realm["clientScopes"] if scope["name"] == "obo-groups")
    mappers = {mapper["name"]: mapper for mapper in scope["protocolMappers"]}

    groups = mappers["idp-groups"]["config"]
    assert groups["user.attribute"] == "idp_groups"
    assert groups["claim.name"] == "groups"
    assert groups["access.token.claim"] == "true"
    assert groups["id.token.claim"] == "false"
    assert mappers["email-verified"]["protocolMapper"] == "oidc-usermodel-property-mapper"
    assert mappers["email-verified"]["config"]["claim.name"] == "email_verified"

    clients = {client["clientId"]: client for client in realm["clients"]}
    assert "obo-groups" in clients["caipe-platform"]["optionalClientScopes"]
    assert "offline_access" in clients["caipe-platform"]["optionalClientScopes"]
    for client_id, client in clients.items():
        assert "obo-groups" not in (client.get("defaultClientScopes") or [])
        if client_id != "caipe-platform":
            assert "obo-groups" not in (client.get("optionalClientScopes") or [])
    assert "obo-groups" not in realm.get("defaultDefaultClientScopes", [])
    assert "obo-groups" not in realm.get("defaultOptionalClientScopes", [])


def test_obo_groups_scope_is_opt_in_on_the_obo_audience_only() -> None:
    _assert_obo_groups_scope_is_optional_on_platform(CHART_REALM_CONFIG)
    _assert_obo_groups_scope_is_optional_on_platform(REALM_CONFIG)


def test_init_token_exchange_installs_obo_groups_scope_on_upgrade() -> None:
    script = INIT_TOKEN_EXCHANGE.read_text()

    assert "_ensure_obo_groups_scope" in script
    assert '"name": "obo-groups"' in script
    assert "optional-client-scopes" in script
    assert '"user.attribute": "idp_groups"' in script
