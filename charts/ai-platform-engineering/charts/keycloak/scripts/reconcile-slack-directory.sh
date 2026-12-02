#!/bin/sh

# The Web UI BFF calls the Slack bot admin API with a Keycloak
# client_credentials token. The same caipe-ui confidential client is used for
# NextAuth's browser sign-in flow, so patch it idempotently rather than relying
# on a destructive realm re-import. The Slack bot verifies the token via JWKS
# and expects the configured admin audience.
_ensure_caipe_ui_slack_admin_client_credentials() {
  local BFF_CLIENT_ID="${OIDC_CLIENT_ID:-caipe-ui}"
  local SLACK_ADMIN_AUDIENCE="${SLACK_BOT_ADMIN_AUDIENCE:-caipe-slack-bot-admin}"
  local AUDIENCE_MAPPER_NAME="slack-bot-admin-audience"

  echo "[slack-directory] Ensuring ${BFF_CLIENT_ID} supports client_credentials for Slack bot admin API ..."
  if [ -z "${AUTH:-}" ]; then
    local _tok
    _tok=$(curl -fsS -X POST "${KC_URL}/realms/master/protocol/openid-connect/token" \
      -d 'grant_type=password&client_id=admin-cli' \
      --data-urlencode "username=${KEYCLOAK_ADMIN:-admin}" \
      --data-urlencode "password=${KEYCLOAK_ADMIN_PASSWORD:-admin}" \
      | grep -o '"access_token" *: *"[^"]*"' | head -1 | sed 's/.*"\([^"]*\)"$/\1/')
    if [ -z "${_tok}" ]; then
      echo "[slack-directory] Failed to acquire an admin token for ${BFF_CLIENT_ID}." >&2
      return 1
    fi
    AUTH="Authorization: Bearer ${_tok}"
  fi

  local UI_CLIENTS_JSON UI_CLIENT_UUID
  if ! UI_CLIENTS_JSON=$(curl -fsS -G -H "${AUTH}" --data-urlencode "clientId=${BFF_CLIENT_ID}" \
    "${KC_URL}/admin/realms/${REALM}/clients"); then
    echo "[slack-directory] Failed to list clients for ${BFF_CLIENT_ID}." >&2
    return 1
  fi
  if ! UI_CLIENT_UUID=$(printf '%s' "${UI_CLIENTS_JSON}" | BFF_CLIENT_ID="${BFF_CLIENT_ID}" python3 -c '
import json
import os
import sys

clients = json.load(sys.stdin)
if not isinstance(clients, list):
    sys.exit("Expected a list of clients")
print(next((client["id"] for client in clients if client["clientId"] == os.environ["BFF_CLIENT_ID"]), ""))
'); then
    echo "[slack-directory] Invalid client list for ${BFF_CLIENT_ID}." >&2
    return 1
  fi

  if [ -z "${UI_CLIENT_UUID}" ]; then
    echo "[slack-directory]   WARNING: client ${BFF_CLIENT_ID} not found — skipping Slack bot admin client_credentials setup."
    return 0
  fi

  local UI_CLIENT_JSON
  if ! UI_CLIENT_JSON=$(curl -fsS -H "${AUTH}" \
    "${KC_URL}/admin/realms/${REALM}/clients/${UI_CLIENT_UUID}") || [ -z "${UI_CLIENT_JSON}" ]; then
    echo "[slack-directory] Failed to fetch client ${BFF_CLIENT_ID}." >&2
    return 1
  fi

  # A default client scope makes the directory grant available to the BFF's
  # client_credentials tokens without broadening another client's access.
  local DIRECTORY_SCOPE_ID
  DIRECTORY_SCOPE_ID=$(curl -sf -H "${AUTH}" "${KC_URL}/admin/realms/${REALM}/client-scopes" \
    | python3 -c 'import json,sys; print(next((s["id"] for s in json.load(sys.stdin) if s.get("name") == "slack:directory:read"), ""))')
  if [ -z "${DIRECTORY_SCOPE_ID}" ]; then
    curl -sf -X POST -H "${AUTH}" -H "Content-Type: application/json" \
      "${KC_URL}/admin/realms/${REALM}/client-scopes" \
      -d '{"name":"slack:directory:read","protocol":"openid-connect","attributes":{"include.in.token.scope":"true","display.on.consent.screen":"false"}}' >/dev/null
    DIRECTORY_SCOPE_ID=$(curl -sf -H "${AUTH}" "${KC_URL}/admin/realms/${REALM}/client-scopes" \
      | python3 -c 'import json,sys; print(next((s["id"] for s in json.load(sys.stdin) if s.get("name") == "slack:directory:read"), ""))')
  fi
  if [ -z "${DIRECTORY_SCOPE_ID}" ]; then
    echo "[slack-directory] Failed to reconcile Slack directory client scope."
    return 1
  fi
  if ! curl -sf -X PUT -H "${AUTH}" \
    "${KC_URL}/admin/realms/${REALM}/clients/${UI_CLIENT_UUID}/default-client-scopes/${DIRECTORY_SCOPE_ID}" >/dev/null; then
    echo "[slack-directory] Failed to bind slack:directory:read to ${BFF_CLIENT_ID}."
    return 1
  fi

  local UPDATED_UI_CLIENT_JSON
  if ! UPDATED_UI_CLIENT_JSON=$(printf '%s' "${UI_CLIENT_JSON}" | \
    SLACK_ADMIN_AUDIENCE="${SLACK_ADMIN_AUDIENCE}" \
    AUDIENCE_MAPPER_NAME="${AUDIENCE_MAPPER_NAME}" \
    python3 -c '
import json
import os
import sys

client = json.load(sys.stdin)
client["serviceAccountsEnabled"] = True
client["publicClient"] = False
client["bearerOnly"] = False
client.setdefault("protocol", "openid-connect")
scopes = client.setdefault("defaultClientScopes", [])
if "slack:directory:read" not in scopes:
    scopes.append("slack:directory:read")

mapper_name = os.environ["AUDIENCE_MAPPER_NAME"]
audience = os.environ["SLACK_ADMIN_AUDIENCE"]
mappers = client.setdefault("protocolMappers", [])
mapper = next((item for item in mappers if item.get("name") == mapper_name), None)
mapper_payload = {
    "name": mapper_name,
    "protocol": "openid-connect",
    "protocolMapper": "oidc-audience-mapper",
    "consentRequired": False,
    "config": {
        "included.custom.audience": audience,
        "id.token.claim": "false",
        "access.token.claim": "true",
        "introspection.token.claim": "true",
    },
}
if mapper is None:
    mappers.append(mapper_payload)
else:
    mapper.update(mapper_payload)

service_role_mapper = {
    "name": "slack-directory-service-roles",
    "protocol": "openid-connect",
    "protocolMapper": "oidc-usermodel-client-role-mapper",
    "consentRequired": False,
    "config": {
        "usermodel.clientRoleMapping.clientId": client["clientId"],
        "claim.name": "slack_bot_admin_roles",
        "jsonType.label": "String",
        "multivalued": "true",
        "access.token.claim": "true",
        "introspection.token.claim": "true",
        "id.token.claim": "false",
        "userinfo.token.claim": "false",
    },
}
existing_service_mapper = next((item for item in mappers if item.get("name") == service_role_mapper["name"]), None)
if existing_service_mapper is None:
    mappers.append(service_role_mapper)
else:
    existing_service_mapper.update(service_role_mapper)

json.dump(client, sys.stdout)
'); then
    echo "[slack-directory] Invalid client data for ${BFF_CLIENT_ID}." >&2
    return 1
  fi

  if ! curl -sf -X PUT -H "${AUTH}" -H "Content-Type: application/json" \
    "${KC_URL}/admin/realms/${REALM}/clients/${UI_CLIENT_UUID}" \
    -d "${UPDATED_UI_CLIENT_JSON}"; then
    echo "[slack-directory] Failed to update ${BFF_CLIENT_ID} for Slack bot admin client_credentials."
    return 1
  fi

  # The shared UI client also issues browser tokens. Only its service-account
  # user receives this role, so browser audience/scope claims cannot authorize directory calls.
  local DIRECTORY_ROLE_JSON SERVICE_ACCOUNT_ID
  DIRECTORY_ROLE_JSON=$(curl -sf -H "${AUTH}" \
    "${KC_URL}/admin/realms/${REALM}/clients/${UI_CLIENT_UUID}/roles/slack-directory-service" || true)
  if [ -z "${DIRECTORY_ROLE_JSON}" ]; then
    curl -sf -X POST -H "${AUTH}" -H "Content-Type: application/json" \
      "${KC_URL}/admin/realms/${REALM}/clients/${UI_CLIENT_UUID}/roles" \
      -d '{"name":"slack-directory-service","description":"BFF service-account access to Slack directory endpoints"}' >/dev/null || return 1
    DIRECTORY_ROLE_JSON=$(curl -sf -H "${AUTH}" \
      "${KC_URL}/admin/realms/${REALM}/clients/${UI_CLIENT_UUID}/roles/slack-directory-service") || return 1
  fi
  SERVICE_ACCOUNT_ID=$(curl -sf -H "${AUTH}" \
    "${KC_URL}/admin/realms/${REALM}/clients/${UI_CLIENT_UUID}/service-account-user" \
    | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])') || return 1
  if [ -z "${SERVICE_ACCOUNT_ID}" ]; then
    echo "[slack-directory] Failed to resolve the Slack directory BFF service account."
    return 1
  fi
  curl -sf -X POST -H "${AUTH}" -H "Content-Type: application/json" \
    "${KC_URL}/admin/realms/${REALM}/users/${SERVICE_ACCOUNT_ID}/role-mappings/clients/${UI_CLIENT_UUID}" \
    -d "[${DIRECTORY_ROLE_JSON}]" >/dev/null || return 1
  curl -sf -X POST -H "${AUTH}" -H "Content-Type: application/json" \
    "${KC_URL}/admin/realms/${REALM}/clients/${UI_CLIENT_UUID}/scope-mappings/clients/${UI_CLIENT_UUID}" \
    -d "[${DIRECTORY_ROLE_JSON}]" >/dev/null || return 1
  echo "[slack-directory]   ${BFF_CLIENT_ID} service account, audience and directory role are ready."
}
