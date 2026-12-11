import { isUnsafeRbacBypassEnabled } from "@/lib/rbac/bypass";
import { originFromNextAuthUrl } from "@/lib/request-origin";

export const PLATFORM_MCP_PATH = "/api/mcp";
export const PLATFORM_MCP_METADATA_PATH = "/.well-known/oauth-protected-resource/api/mcp";
export const PLATFORM_MCP_SCOPE = "caipe-mcp-dcr";

export function platformMcpOrigin(): string | null {
  if (process.env.CAIPE_PLATFORM_MCP_ENABLED !== "true" || isUnsafeRbacBypassEnabled()) return null;
  const origin = originFromNextAuthUrl();
  if (!origin) return null;
  const url = new URL(origin);
  if (url.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return origin;
  return null;
}

export function platformMcpOAuth() {
  if (process.env.CAIPE_PLATFORM_MCP_OAUTH_ENABLED !== "true") return null;
  const origin = platformMcpOrigin();
  const issuer = process.env.OIDC_ISSUER?.trim().replace(/\/+$/, "");
  if (!origin || !issuer) return null;
  try {
    const url = new URL(issuer);
    if (url.username || url.password || url.hash || url.search ||
        (url.protocol !== "https:" &&
          (url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) return null;
  } catch {
    return null;
  }
  return {
    resource: new URL(PLATFORM_MCP_PATH, origin).href,
    metadataUrl: new URL(PLATFORM_MCP_METADATA_PATH, origin).href,
    issuer,
  };
}
