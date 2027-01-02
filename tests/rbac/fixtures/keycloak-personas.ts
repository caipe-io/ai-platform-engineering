/**
 * Persona provisioning for the RBAC e2e suite.
 *
 * `deploy/keycloak/init-idp.sh` no longer seeds demo users, so the suite
 * creates its own persona accounts through the Keycloak Admin API before any
 * spec mints a token (see `tests/rbac/e2e/global-setup.ts`).
 *
 * Idempotent: an existing fixture-owned user is updated and its password reset, so reruns
 * against a long-lived stack converge on the same state.
 *
 * `frank_service_account` is a client-credentials principal and has no user.
 */

// Explicit extension so `node seed-personas.mts` can load this file directly.
import { PERSONAS, type PersonaName } from "./keycloak.ts";

const DEFAULT_PASSWORD = "test-password-123"; // test-only, matches keycloak.ts

const OWNER_ATTRIBUTE = "caipe_fixture_owner";
const OWNER_VALUE = "rbac-e2e";

export interface PersonaUser {
  readonly username: PersonaName;
  readonly email: string;
  readonly firstName: string;
  readonly lastName: string;
}

const USER_PERSONAS = PERSONAS.filter(
  (name): name is Exclude<PersonaName, "frank_service_account"> =>
    name !== "frank_service_account",
);

function toTitle(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/** `alice_admin` → alice@example.com, "Alice", "Admin". */
export const PERSONA_USERS: readonly PersonaUser[] = USER_PERSONAS.map((username) => {
  const [first, ...rest] = username.split("_");
  return {
    username,
    email: `${first}@example.com`,
    firstName: toTitle(first),
    lastName: rest.map(toTitle).join(" ") || "Persona",
  };
});

function kcBaseUrl(): string {
  return (process.env.KEYCLOAK_URL ?? "http://localhost:7080").replace(/\/$/, "");
}

function kcRealm(): string {
  return process.env.KEYCLOAK_REALM ?? "caipe";
}

function personaPassword(name: PersonaName): string {
  return process.env[`${name.toUpperCase()}_PASSWORD`] ?? DEFAULT_PASSWORD;
}

async function adminToken(): Promise<string> {
  const body = new URLSearchParams({
    grant_type: "password",
    client_id: "admin-cli",
    username: process.env.KEYCLOAK_ADMIN ?? "admin",
    password: process.env.KEYCLOAK_ADMIN_PASSWORD ?? "admin",
  });
  const resp = await fetch(`${kcBaseUrl()}/realms/master/protocol/openid-connect/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  if (!resp.ok) {
    throw new Error(`Keycloak admin token request failed: HTTP ${resp.status} — ${await resp.text()}`);
  }
  const data = (await resp.json()) as { access_token?: string };
  if (!data.access_token) throw new Error("Keycloak admin token response had no access_token");
  return data.access_token;
}

async function adminCall(
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  const resp = await fetch(`${kcBaseUrl()}/admin/realms/${kcRealm()}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const createConflict = method === "POST" && path === "/users" && resp.status === 409;
  if (!resp.ok && !createConflict) {
    throw new Error(`Keycloak ${method} ${path} failed: HTTP ${resp.status} — ${await resp.text()}`);
  }
  return resp;
}

async function findOwnedUserId(token: string, username: string): Promise<string | undefined> {
  const resp = await adminCall(
    token,
    "GET",
    `/users?username=${encodeURIComponent(username)}&exact=true&briefRepresentation=false`,
  );
  const users = (await resp.json()) as Array<{
    id: string;
    username: string;
    attributes?: Record<string, string[]>;
  }>;
  const user = users.find((candidate) => candidate.username === username);
  if (user && !user.attributes?.[OWNER_ATTRIBUTE]?.includes(OWNER_VALUE)) {
    throw new Error(`Keycloak user ${username} already exists without the RBAC fixture ownership marker`);
  }
  return user?.id;
}

/**
 * Declare the ownership attribute in the realm user profile. Keycloak drops
 * undeclared attributes unless the realm allows unmanaged ones, which would
 * make every persona look unowned.
 */
async function ensureOwnerAttributeDeclared(token: string): Promise<void> {
  const resp = await adminCall(token, "GET", "/users/profile");
  const profile = (await resp.json()) as { attributes?: Array<Record<string, unknown>> };
  const attributes = profile.attributes ?? [];
  if (attributes.some((attribute) => attribute.name === OWNER_ATTRIBUTE)) return;
  attributes.push({
    name: OWNER_ATTRIBUTE,
    displayName: "RBAC fixture owner",
    validations: {},
    annotations: {},
    permissions: { view: ["admin"], edit: ["admin"] },
    multivalued: false,
  });
  await adminCall(token, "PUT", "/users/profile", { ...profile, attributes });
}

/** Create or reconcile every persona user and set its password. */
export async function ensurePersonaUsers(): Promise<void> {
  const token = await adminToken();
  await ensureOwnerAttributeDeclared(token);
  for (const persona of PERSONA_USERS) {
    const representation = {
      username: persona.username,
      email: persona.email,
      firstName: persona.firstName,
      lastName: persona.lastName,
      enabled: true,
      emailVerified: true,
      requiredActions: [],
      attributes: { [OWNER_ATTRIBUTE]: [OWNER_VALUE] },
    };
    let id = await findOwnedUserId(token, persona.username);
    let needsUpdate = Boolean(id);
    if (!id) {
      const created = await adminCall(token, "POST", "/users", representation);
      id = await findOwnedUserId(token, persona.username);
      needsUpdate = created.status === 409;
    }
    if (!id) {
      // A 409 with no user under this username means the email is taken, for
      // example by the shell user caipe-ui creates for BOOTSTRAP_ADMIN_EMAILS.
      // Seed personas before caipe-ui starts (see `make test-rbac-up`).
      throw new Error(
        `Keycloak user ${persona.username} was not found after create; ` +
          `another user may already own ${persona.email}`,
      );
    }
    if (needsUpdate) await adminCall(token, "PUT", `/users/${id}`, representation);
    await adminCall(token, "PUT", `/users/${id}/reset-password`, {
      type: "password",
      value: personaPassword(persona.username),
      temporary: false,
    });
  }
}
