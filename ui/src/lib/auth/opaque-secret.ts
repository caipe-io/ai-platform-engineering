import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export function randomOpaqueSecret(bytes = 32, encoding: "base64url" | "hex" = "base64url"): string {
  return randomBytes(bytes).toString(encoding);
}

export function opaqueSecretDigest(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

export function matchesOpaqueSecretDigest(secret: string, storedDigest: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(storedDigest)) return false;
  return timingSafeEqual(Buffer.from(storedDigest, "hex"), Buffer.from(opaqueSecretDigest(secret), "hex"));
}
