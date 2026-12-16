import { ApiError } from "@/lib/api-error";
import { getRagServerUrl } from "@/lib/rag-source-ingestion.server";

/** The deployment owns transport security. Never derive the bearer token destination from a request. */
export function getRagAdminUrl(): string {
  const raw = getRagServerUrl();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ApiError("Invalid RAG server URL.", 503, "RAG_ADMIN_TRANSPORT");
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password ||
      url.href.includes("?") || url.href.includes("#")) {
    throw new ApiError("Invalid RAG server URL.", 503, "RAG_ADMIN_TRANSPORT");
  }
  return url.href.replace(/\/+$/, "");
}
