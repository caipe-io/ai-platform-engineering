import { ApiError } from "@/lib/api-error";
import { getRagServerUrl } from "@/lib/rag-source-ingestion.server";

/** Service-mesh TLS is transparent to fetch. Trust only the exact origin
 * the operator identifies as protected, never a hostname suffix or subnet. */
export function getRagAdminUrl(): string {
  const raw = getRagServerUrl();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ApiError("Invalid RAG server URL.", 503, "RAG_ADMIN_TRANSPORT");
  }
  const mesh = url.protocol === "http:" && url.origin === process.env.RAG_ADMIN_MTLS_ORIGIN;
  if ((url.protocol !== "https:" && !mesh) || url.username || url.password ||
      url.href.includes("?") || url.href.includes("#")) {
    throw new ApiError("Configure HTTPS or a protected mesh origin for RAG administration.", 503, "RAG_ADMIN_TRANSPORT");
  }
  return url.href.replace(/\/+$/, "");
}
