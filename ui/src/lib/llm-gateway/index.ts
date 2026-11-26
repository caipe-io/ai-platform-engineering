import { ApiError } from "@/lib/api-error";

import type { LlmGatewayAdapter } from "./adapter";
import { NoneLlmGatewayAdapter } from "./none-adapter";

export * from "./adapter";
export { NoneLlmGatewayAdapter } from "./none-adapter";

/** Named adapters the spec plans; each is added by its own task and rejected until then. */
const PLANNED_ADAPTERS = new Set(["litellm", "agentgateway", "agentrouter", "kong"]);

/**
 * Resolve the management adapter from LLM_GATEWAY_ADAPTER (BFF only). Defaults to `none`.
 * A misconfigured adapter fails loudly instead of silently falling back to `none`.
 */
export function getLlmGatewayAdapter(env: Record<string, string | undefined> = process.env): LlmGatewayAdapter {
  const name = (env.LLM_GATEWAY_ADAPTER ?? "").trim().toLowerCase() || "none";
  if (name === "none") return new NoneLlmGatewayAdapter();
  const reason = PLANNED_ADAPTERS.has(name) ? "is not available yet" : "is not a known adapter";
  throw new ApiError(`LLM_GATEWAY_ADAPTER "${name}" ${reason}; use "none".`, 500, "LLM_GATEWAY_ADAPTER_INVALID");
}
