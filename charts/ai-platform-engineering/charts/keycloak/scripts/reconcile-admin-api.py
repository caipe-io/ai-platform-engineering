"""Assign Keycloak's built-in Admin API scope to selected existing clients."""

import json
import os
from time import monotonic, sleep
from typing import Any
from urllib.error import HTTPError
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen


SCOPE = "kc-admin-api"
STARTUP_TIMEOUT_SECONDS = 300
TRANSIENT_HTTP_STATUS = {408, 429, 500, 502, 503, 504}


def get_admin_token(base: str, body: bytes) -> str:
  deadline = monotonic() + STARTUP_TIMEOUT_SECONDS
  while (remaining := deadline - monotonic()) > 0:
    try:
      with urlopen(f"{base}/realms/master/protocol/openid-connect/token", data=body, timeout=min(10, remaining)) as response:
        return json.load(response)["access_token"]
    except HTTPError as error:
      if error.code not in TRANSIENT_HTTP_STATUS:
        raise SystemExit(f"[admin-api-scopes] Keycloak rejected the admin token request (HTTP {error.code}).") from None
      error.close()
    except OSError:
      pass
    sleep(max(0, min(5, deadline - monotonic())))
  raise SystemExit(f"[admin-api-scopes] Keycloak did not accept admin token requests within {STARTUP_TIMEOUT_SECONDS} seconds.")


def reconcile(base: str, realm: str, client_ids: list[str], admin_token: str, optional_client: str = "") -> None:
  realm_url = f"{base}/admin/realms/{quote(realm, safe='')}"

  def request(path: str, method: str = "GET") -> Any:
    req = Request(realm_url + path, method=method, headers={"Authorization": f"Bearer {admin_token}"})
    with urlopen(req, timeout=10) as response:
      return json.load(response) if method == "GET" else None

  scopes = [row for row in request("/client-scopes") if row["name"] == SCOPE]
  if not scopes:
    print(f"[admin-api-scopes] Built-in {SCOPE} scope unavailable. Skipping older Keycloak.")
    return
  if len(scopes) != 1:
    raise SystemExit(f"[admin-api-scopes] Expected exactly one {SCOPE} scope.")
  scope_id = scopes[0]["id"]

  clients = []
  targets = dict.fromkeys(client_ids, True)
  if optional_client:
    targets.setdefault(optional_client, False)
  for name, required in targets.items():
    rows = request("/clients?" + urlencode({"clientId": name}))
    matches = [row for row in rows if row.get("clientId") == name]
    if not matches and not required:
      print(f"[admin-api-scopes] WARNING: Optional Webex client {name!r} is missing. Skipping it.")
      continue
    if len(matches) != 1:
      raise SystemExit(f"[admin-api-scopes] Expected exactly one client matching {name!r}.")
    clients.append((name, quote(matches[0]["id"], safe="")))

  for name, client_id in clients:
    defaults = f"/clients/{client_id}/default-client-scopes"
    if not any(row["id"] == scope_id for row in request(defaults)):
      request(f"{defaults}/{quote(scope_id, safe='')}", "PUT")
      print(f"[admin-api-scopes] Assigned {SCOPE} default scope to {name!r}.")


def main() -> None:
  client_ids = json.loads(os.environ["KEYCLOAK_ADMIN_API_CLIENTS"])
  if not isinstance(client_ids, list) or any(not isinstance(client, str) or not client.strip() for client in client_ids):
    raise SystemExit("[admin-api-scopes] authReconcile.adminApiClients must be a list of nonempty client IDs.")
  configured_client = os.environ.get("KEYCLOAK_ADMIN_CLIENT_ID", "").strip()
  # UI stacks pass their effective secret, including an empty value for password
  # fallback. Standalone Compose requests a client by ID alone.
  secret = os.environ.get("KEYCLOAK_ADMIN_CLIENT_SECRET")
  if configured_client and (secret is None or secret.strip()):
    client_ids.append(configured_client)
  base = os.environ["KC_URL"].rstrip("/")
  body = urlencode(
    {
      "grant_type": "password",
      "client_id": "admin-cli",
      "username": os.environ["KEYCLOAK_ADMIN"],
      "password": os.environ["KEYCLOAK_ADMIN_PASSWORD"],
    }
  ).encode()
  admin_token = get_admin_token(base, body)
  webex_client = ""
  if os.environ.get("KEYCLOAK_WEBEX_BOT_ADMIN_CLIENT_SECRET", "").strip():
    webex_client = os.environ.get("KEYCLOAK_WEBEX_BOT_ADMIN_CLIENT_ID", "")
  reconcile(base, os.environ["KC_REALM"], client_ids, admin_token, webex_client)


if __name__ == "__main__":
  main()
