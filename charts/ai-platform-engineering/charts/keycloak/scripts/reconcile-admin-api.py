"""Assign Keycloak's built-in Admin API scope to selected existing clients."""

import json
import os
from typing import Any
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen


SCOPE = "kc-admin-api"


def reconcile(base: str, realm: str, client_ids: list[str], admin_token: str) -> None:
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
  for name in dict.fromkeys(client_ids):
    rows = request("/clients?" + urlencode({"clientId": name}))
    matches = [row for row in rows if row.get("clientId") == name]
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
  base = os.environ["KC_URL"].rstrip("/")
  body = urlencode(
    {
      "grant_type": "password",
      "client_id": "admin-cli",
      "username": os.environ["KEYCLOAK_ADMIN"],
      "password": os.environ["KEYCLOAK_ADMIN_PASSWORD"],
    }
  ).encode()
  with urlopen(f"{base}/realms/master/protocol/openid-connect/token", data=body, timeout=10) as response:
    admin_token = json.load(response)["access_token"]
  reconcile(base, os.environ["KC_REALM"], client_ids, admin_token)


if __name__ == "__main__":
  main()
