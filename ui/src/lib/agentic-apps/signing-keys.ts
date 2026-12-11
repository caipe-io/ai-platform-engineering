import { createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { calculateJwkThumbprint, type JSONWebKeySet } from "jose";

type AsymmetricSigningConfig = {
  issuer: string;
  privateKey: KeyObject;
  kid: string;
  jwks: JSONWebKeySet;
};

let signingConfig: Promise<AsymmetricSigningConfig> | undefined;

export async function getAsymmetricSigningConfig(
  legacyIssuer: string,
): Promise<AsymmetricSigningConfig | null> {
  const issuer = process.env.AGENTIC_APP_TOKEN_RS256_ISSUER?.trim();
  const privateKeyFile = process.env.AGENTIC_APP_TOKEN_RS256_PRIVATE_KEY_FILE?.trim();
  const overlapKeyFile = process.env.AGENTIC_APP_TOKEN_RS256_OVERLAP_PUBLIC_KEY_FILE?.trim();
  if (!issuer && !privateKeyFile && !overlapKeyFile) return null;

  const issuerUrl = issuer ? URL.parse(issuer) : null;
  if (
    !issuer?.startsWith("https://") || issuer === legacyIssuer ||
    !issuerUrl || issuerUrl.username || issuerUrl.password || issuerUrl.search || issuerUrl.hash
  ) {
    throw new Error("AGENTIC_APP_TOKEN_RS256_ISSUER must be a distinct HTTPS issuer URL");
  }
  if (!privateKeyFile) {
    throw new Error("AGENTIC_APP_TOKEN_RS256_PRIVATE_KEY_FILE is required for RS256");
  }

  // The signer and JWKS use the same immutable key snapshot for this process.
  return signingConfig ??= loadSigningConfig(issuer, privateKeyFile, overlapKeyFile);
}

async function loadSigningConfig(
  issuer: string,
  privateKeyFile: string,
  overlapKeyFile?: string,
): Promise<AsymmetricSigningConfig> {
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey(readFileSync(privateKeyFile));
  } catch {
    throw new Error("Cannot read an RSA private key from AGENTIC_APP_TOKEN_RS256_PRIVATE_KEY_FILE");
  }
  const active = await publicSigningJwk(createPublicKey(privateKey));
  const keys = [active];
  if (overlapKeyFile) {
    let overlapKey: KeyObject;
    try {
      const pem = readFileSync(overlapKeyFile, "utf8").trim();
      if (!pem.startsWith("-----BEGIN PUBLIC KEY-----")) throw new Error("Expected SPKI PEM");
      overlapKey = createPublicKey(pem);
    } catch {
      throw new Error("Cannot read a public key from AGENTIC_APP_TOKEN_RS256_OVERLAP_PUBLIC_KEY_FILE");
    }
    const overlap = await publicSigningJwk(overlapKey);
    if (overlap.kid === active.kid) throw new Error("RS256 overlap key must differ from the active key");
    keys.push(overlap);
  }

  return { issuer, privateKey, kid: active.kid, jwks: { keys } };
}

async function publicSigningJwk(key: KeyObject) {
  if (key.asymmetricKeyType !== "rsa" || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
    throw new Error("RS256 requires RSA keys of at least 2048 bits");
  }
  const jwk = key.export({ format: "jwk" });
  return { ...jwk, alg: "RS256", use: "sig", kid: await calculateJwkThumbprint(jwk) };
}
