import { ApiError } from "@/lib/api-error";
import { getRagServerUrl } from "@/lib/rag-source-ingestion.server";

/** Service-mesh TLS is transparent to fetch. Trust only the exact origin
 * the operator identifies as protected, never a hostname suffix or subnet. */
export function getRagAdminUrl(): string {
  // An admin-only TLS listener lets ingestion keep using its existing URL.
  // Never retry a failed override against the ingestion endpoint.
  const override = process.env.RAG_ADMIN_SERVER_URL;
  const raw = override || getRagServerUrl();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ApiError("Invalid RAG server URL.", 503, "RAG_ADMIN_TRANSPORT");
  }
  const mesh = !override && url.protocol === "http:" && url.origin === process.env.RAG_ADMIN_MTLS_ORIGIN;
  if ((url.protocol !== "https:" && !mesh) || url.username || url.password ||
      url.href.includes("?") || url.href.includes("#")) {
    throw new ApiError("Configure HTTPS or a protected mesh origin for RAG administration.", 503, "RAG_ADMIN_TRANSPORT");
  }
  return url.href.replace(/\/+$/, "");
}
