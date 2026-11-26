/**
 * Control-plane contract for bring-your-own LLM gateways (spec contract ⑤).
 *
 * The UI backend manages a gateway only through this interface and renders only
 * what `capabilities()` declares. Inference routing is separate (LLM_GATEWAY_ENABLED).
 */
import { ApiError } from "@/lib/api-error";

export const LLM_GATEWAY_CAPABILITIES = [
  "models.list",
  "principals.ensure",
  "limits.user",
  "limits.agent",
  "limits.team",
  "limits.budget_usd",
  "limits.tokens",
  "limits.rpm",
  "usage.read",
  "keys.issue",
] as const;

export type LlmGatewayCapability = (typeof LLM_GATEWAY_CAPABILITIES)[number];

export type LlmGatewayPrincipal =
  | { type: "user"; id: string }
  | { type: "agent"; id: string; teamId: string }
  | { type: "team"; id: string };

export interface LlmGatewayLimit {
  limitType: "budget_usd" | "tokens" | "rpm";
  amount: number;
  window: string;
}

export interface LlmGatewayUsage {
  spendUsd?: number;
  tokens?: number;
  remaining?: number;
}

export interface LlmGatewayModel {
  id: string;
}

export interface LlmGatewayAdapter {
  readonly name: string;
  capabilities(): ReadonlySet<LlmGatewayCapability>;
  listModels(): Promise<LlmGatewayModel[]>;
  /** Idempotent: safe to retry. */
  ensurePrincipal(principal: LlmGatewayPrincipal): Promise<void>;
  /** Idempotent: safe to retry. */
  setLimit(principal: LlmGatewayPrincipal, limit: LlmGatewayLimit): Promise<LlmGatewayLimit>;
  getUsage(principal: LlmGatewayPrincipal, window: string): Promise<LlmGatewayUsage>;
}

/** An adapter does not implement an operation; the UI hides the control instead of failing silently. */
export class LlmGatewayNotSupportedError extends ApiError {
  constructor(adapter: string, operation: string) {
    super(`The "${adapter}" LLM gateway adapter does not support ${operation}.`, 501, "LLM_GATEWAY_NOT_SUPPORTED");
    this.name = "LlmGatewayNotSupportedError";
  }
}
