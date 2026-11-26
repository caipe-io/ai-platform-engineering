import {
  LlmGatewayNotSupportedError,
  type LlmGatewayAdapter,
  type LlmGatewayCapability,
  type LlmGatewayLimit,
  type LlmGatewayModel,
  type LlmGatewayUsage,
} from "./adapter";

const NO_CAPABILITIES: ReadonlySet<LlmGatewayCapability> = new Set();

/**
 * Adapter `none`: the operator manages gateway principals, keys and limits outside CAIPE.
 * Models still come from configuration or the LLM Models UI; inference routing is unaffected.
 */
export class NoneLlmGatewayAdapter implements LlmGatewayAdapter {
  readonly name = "none";

  capabilities(): ReadonlySet<LlmGatewayCapability> {
    return NO_CAPABILITIES;
  }

  async listModels(): Promise<LlmGatewayModel[]> {
    throw new LlmGatewayNotSupportedError(this.name, "model listing");
  }

  async ensurePrincipal(): Promise<void> {
    throw new LlmGatewayNotSupportedError(this.name, "principal provisioning");
  }

  async setLimit(): Promise<LlmGatewayLimit> {
    throw new LlmGatewayNotSupportedError(this.name, "limits");
  }

  async getUsage(): Promise<LlmGatewayUsage> {
    throw new LlmGatewayNotSupportedError(this.name, "usage");
  }
}
