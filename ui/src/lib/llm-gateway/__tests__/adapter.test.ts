/** @jest-environment node */

import { getLlmGatewayAdapter, LlmGatewayNotSupportedError, NoneLlmGatewayAdapter } from "@/lib/llm-gateway";

describe("getLlmGatewayAdapter", () => {
  it("defaults to the none adapter", () => {
    expect(getLlmGatewayAdapter({}).name).toBe("none");
    expect(getLlmGatewayAdapter({ LLM_GATEWAY_ADAPTER: "  " }).name).toBe("none");
    expect(getLlmGatewayAdapter({ LLM_GATEWAY_ADAPTER: "NONE" }).name).toBe("none");
  });

  it("rejects planned adapters that are not implemented yet", () => {
    expect(() => getLlmGatewayAdapter({ LLM_GATEWAY_ADAPTER: "litellm" })).toThrow(/not available yet/);
  });

  it("rejects unknown adapters instead of falling back to none", () => {
    expect(() => getLlmGatewayAdapter({ LLM_GATEWAY_ADAPTER: "example" })).toThrow(/not a known adapter/);
  });
});

describe("NoneLlmGatewayAdapter", () => {
  const adapter = new NoneLlmGatewayAdapter();

  it("declares no capabilities", () => {
    expect(adapter.capabilities().size).toBe(0);
  });

  it.each([
    ["listModels", () => adapter.listModels()],
    ["ensurePrincipal", () => adapter.ensurePrincipal()],
    ["setLimit", () => adapter.setLimit()],
    ["getUsage", () => adapter.getUsage()],
  ])("%s returns NotSupported (501)", async (_name, call) => {
    await expect(call()).rejects.toBeInstanceOf(LlmGatewayNotSupportedError);
    await expect(call()).rejects.toMatchObject({ statusCode: 501, code: "LLM_GATEWAY_NOT_SUPPORTED" });
  });
});
