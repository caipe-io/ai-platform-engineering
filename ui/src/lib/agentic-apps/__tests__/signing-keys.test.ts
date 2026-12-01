/** @jest-environment node */

import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalJWKSet, decodeProtectedHeader, SignJWT } from "jose";

const issuer = "https://host.example.test";
const input = {
  appId: "example-app",
  subject: "example-user",
  scopes: ["example-app:read"],
  decisionId: "example-decision",
  correlationId: "example-correlation",
};

describe("Agentic App RS256 signing", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "agentic-app-keys-"));
    jest.replaceProperty(process, "env", { ...process.env, AGENTIC_APPS_INSTALL_ENABLED: "true" });
    delete process.env.AGENTIC_APP_TOKEN_SECRET;
    delete process.env.AGENTIC_APP_TOKEN_RS256_ISSUER;
    delete process.env.AGENTIC_APP_TOKEN_RS256_PRIVATE_KEY_FILE;
    delete process.env.AGENTIC_APP_TOKEN_RS256_OVERLAP_PUBLIC_KEY_FILE;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(directory, { recursive: true });
  });

  function createKeyFiles(name: string) {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const privatePath = join(directory, `${name}-private.pem`);
    const publicPath = join(directory, `${name}-public.pem`);
    writeFileSync(privatePath, privateKey.export({ format: "pem", type: "pkcs8" }));
    writeFileSync(publicPath, publicKey.export({ format: "pem", type: "spki" }));
    return { privateKey, privatePath, publicPath };
  }

  async function withReplica(
    active: string,
    overlap: string | undefined,
    test: (tokens: typeof import("../tokens"), jwksResponse: Response) => Promise<void>,
  ) {
    process.env.AGENTIC_APP_TOKEN_RS256_ISSUER = issuer;
    process.env.AGENTIC_APP_TOKEN_RS256_PRIVATE_KEY_FILE = active;
    if (overlap) process.env.AGENTIC_APP_TOKEN_RS256_OVERLAP_PUBLIC_KEY_FILE = overlap;
    else delete process.env.AGENTIC_APP_TOKEN_RS256_OVERLAP_PUBLIC_KEY_FILE;
    await jest.isolateModulesAsync(async () => {
      const tokens = await import("../tokens");
      const { GET } = await import("@/app/api/agentic-apps/.well-known/jwks.json/route");
      await tokens.validateAgenticAppTokenConfiguration(["RS256"]);
      await test(tokens, await GET());
    });
  }

  it("publishes a public-only key and enforces the RS256 token contract", async () => {
    const key = createKeyFiles("example");
    await withReplica(key.privatePath, undefined, async (tokens, response) => {
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("public, max-age=60, must-revalidate");
      const jwks = await response.json();
      expect(Object.keys(jwks.keys[0]).sort()).toEqual(["alg", "e", "kid", "kty", "n", "use"]);
      const verify = { issuer, jwks: createLocalJWKSet(jwks) };
      const { token } = await tokens.mintAgenticAppToken(input, "RS256");
      const { kid } = decodeProtectedHeader(token);
      expect(kid).toBe(jwks.keys[0].kid);
      const claims = await tokens.verifyAgenticAppToken(token, input.appId, verify);
      expect(claims).toMatchObject({ sub: input.subject, scp: input.scopes, iss: issuer });
      await expect(tokens.verifyAgenticAppToken(token, "other-app", verify)).rejects.toThrow(/audience/);
      await expect(tokens.verifyAgenticAppToken(token, input.appId, { ...verify, issuer: "https://other.example.test" })).rejects.toThrow(/iss/);
      const { token: expired } = await tokens.mintAgenticAppToken({ ...input, ttlSeconds: -1 }, "RS256");
      await expect(tokens.verifyAgenticAppToken(expired, input.appId, verify)).rejects.toThrow(/exp/);
      const mismatchedApp = await new SignJWT({ ...claims, app_id: "other-app" })
        .setProtectedHeader({ alg: "RS256", typ: "JWT", kid }).sign(key.privateKey);
      await expect(tokens.verifyAgenticAppToken(mismatchedApp, input.appId, verify)).rejects.toThrow(/app id/);

      process.env.AGENTIC_APP_TOKEN_SECRET = "dedicated-test-secret-long-enough";
      const legacy = await tokens.mintAgenticAppToken(input);
      await expect(tokens.verifyAgenticAppToken(legacy.token, input.appId, verify)).rejects.toThrow(/alg/);
      await expect(tokens.verifyAgenticAppToken(legacy.token, input.appId)).resolves.toMatchObject({ sub: input.subject });
    });
  });

  it("verifies both keys during a rolling rotation and rejects the retired key", async () => {
    const current = createKeyFiles("current");
    const next = createKeyFiles("next");
    let previousToken = "";
    let currentToken = "";
    let stagedKeys: ReturnType<typeof createLocalJWKSet>;
    await withReplica(current.privatePath, next.publicPath, async (tokens, response) => {
      const jwks = await response.json();
      expect(jwks.keys).toHaveLength(2);
      stagedKeys = createLocalJWKSet(jwks);
      previousToken = (await tokens.mintAgenticAppToken(input, "RS256")).token;
    });
    await withReplica(next.privatePath, current.publicPath, async (tokens, response) => {
      const verify = { issuer, jwks: createLocalJWKSet(await response.json()) };
      currentToken = (await tokens.mintAgenticAppToken(input, "RS256")).token;
      await expect(tokens.verifyAgenticAppToken(currentToken, input.appId, { issuer, jwks: stagedKeys }))
        .resolves.toMatchObject({ sub: input.subject });
      for (const token of [previousToken, currentToken]) {
        await expect(tokens.verifyAgenticAppToken(token, input.appId, verify)).resolves.toMatchObject({ sub: input.subject });
      }
    });
    await withReplica(next.privatePath, undefined, async (tokens, response) => {
      const verify = { issuer, jwks: createLocalJWKSet(await response.json()) };
      await expect(tokens.verifyAgenticAppToken(currentToken, input.appId, verify)).resolves.toMatchObject({ sub: input.subject });
      await expect(tokens.verifyAgenticAppToken(previousToken, input.appId, verify)).rejects.toThrow(/no applicable key/i);
    });
  });

  it("keeps JWKS unavailable without a key and refuses RS256 rather than falling back", async () => {
    const tokens = await import("../tokens");
    const { GET } = await import("@/app/api/agentic-apps/.well-known/jwks.json/route");
    process.env.AGENTIC_APP_TOKEN_SECRET = "dedicated-test-secret-long-enough";
    expect((await GET()).status).toBe(404);
    await expect(tokens.validateAgenticAppTokenConfiguration(["HS256"])).resolves.toBeUndefined();
    await expect(tokens.validateAgenticAppTokenConfiguration(["RS256"])).rejects.toThrow(/not configured/);
    await expect(tokens.mintAgenticAppToken(input, "RS256")).rejects.toThrow(/not configured/);
  });
});
