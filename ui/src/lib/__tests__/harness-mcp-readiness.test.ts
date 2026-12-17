/** @jest-environment node */
import { checkHarnessMcpReadiness } from "../harness-mcp-readiness";
import { ApiError } from "@/lib/api-error";
const mockList = jest.fn();
const mockServers = jest.fn();
const mockPermission = jest.fn();
jest.mock("@/lib/mongodb", () => ({ getCollection: async () => ({ find: () => ({ toArray: async () => mockServers() }) }) }));
jest.mock("@/lib/mcp-http-server-client", () => ({ listHttpMcpTools: (...args: unknown[]) => mockList(...args) }));
jest.mock("@/lib/rbac/resource-authz", () => ({ filterResourcesByPermission: (...args: unknown[]) => mockPermission(...args) }));
const auth = { subject: "test-user", bearerToken: "caller-token", authenticatedUser: { session: { sub: "test-user", accessToken: "caller-token" } } } as never;
beforeEach(() => { jest.resetAllMocks(); mockServers.mockReturnValue([{ _id: "primary", endpoint: "https://upstream.example.test/mcp", enabled: true }]); process.env.AGENT_GATEWAY_URL = "http://gateway.example.test:4000"; mockPermission.mockImplementation(async (_session, servers) => servers); mockList.mockResolvedValue({ tools: [{ name: "lookup" }] }); });
beforeEach(() => { jest.spyOn(console, "warn").mockImplementation(() => {}); });
afterEach(() => { jest.restoreAllMocks(); });
it("lists once per authorized server with the real caller and agent, without invoking tools", async () => {
  expect(await checkHarnessMcpReadiness("example", ["primary.lookup", "primary.lookup"], auth)).toBeUndefined();
  expect(mockList).toHaveBeenCalledTimes(1);
  expect(mockList).toHaveBeenCalledWith(expect.objectContaining({ agentId: "example", session: expect.objectContaining({ sub: "test-user" }), server: expect.objectContaining({ endpoint: "http://gateway.example.test:4000/mcp/primary" }) }));
});
it.each([
  [new ApiError("private endpoint detail", 502, "MCP_INIT_FAILED"), "MCP_INIT_FAILED"],
  [new ApiError("private endpoint detail", 502, "MCP_LIST_INVALID"), "MCP_LIST_INVALID"],
  [new ApiError("private endpoint detail", 503, "AGENT_CONTEXT_UNAVAILABLE"), "AGENT_CONTEXT_UNAVAILABLE"],
  [new ApiError("private endpoint detail", 502, "private-error-code"), "mcp_error"],
  [new SyntaxError("private endpoint detail"), "invalid_response"],
  [new TypeError("private endpoint detail"), "connection"],
  [new DOMException("private endpoint detail", "AbortError"), "timeout"],
  [new Error("private endpoint detail"), "unexpected"],
])("reports unreachable catalogs with sanitized diagnostic category %s", async (error, category) => {
  mockList.mockRejectedValue(error);
  const result = await checkHarnessMcpReadiness("example", ["primary.lookup"], auth);
  expect(result).toMatchObject({ ready: false, code: "HARNESS_AGENT_NOT_READY" });
  expect(JSON.stringify(result)).not.toContain("private endpoint detail");
  expect(console.warn).toHaveBeenCalledWith("[harness-mcp-readiness] Catalog initialization failed", { agentId: "example", serverId: "primary", category });
  const logs = JSON.stringify(jest.mocked(console.warn).mock.calls);
  expect(logs).not.toContain("private endpoint detail");
  expect(logs).not.toContain("private-error-code");
  expect(logs).not.toContain("caller-token");
  expect(logs).not.toContain("upstream.example.test");
});
it("blocks missing tools without dispatching a run", async () => {
  mockList.mockResolvedValue({ tools: [] });
  expect((await checkHarnessMcpReadiness("example", ["primary.lookup"], auth))?.ready).toBe(false);
});
it("does not probe unauthorized servers or manufacture diagnostic access", async () => {
  mockPermission.mockResolvedValue([]);
  expect(await checkHarnessMcpReadiness("example", ["primary.lookup"], auth)).toBeUndefined();
  expect(mockList).not.toHaveBeenCalled();
});
it.each(["MCP_AUTH_REQUIRED", "MCP_CREDENTIAL_UNAVAILABLE", "MCP_TOOL_ACCESS_DENIED"])("preserves existing unavailable-tool handling for %s", async code => {
  mockList.mockRejectedValue(new ApiError("Denied", 401, code));
  expect(await checkHarnessMcpReadiness("example", ["primary.lookup"], auth)).toBeUndefined();
  expect(console.warn).not.toHaveBeenCalled();
});
it("does not connect for tool-free conversations", async () => {
  expect(await checkHarnessMcpReadiness("example", [], auth)).toBeUndefined();
  expect(mockList).not.toHaveBeenCalled();
});

it("checks only each server's own pinned tools when IDs share a prefix", async () => {
  mockServers.mockReturnValue([{ _id: "primary", enabled: true }, { _id: "primary.child", enabled: true }]);
  expect(await checkHarnessMcpReadiness("example", ["primary.lookup", "primary.child.lookup"], auth)).toBeUndefined();
  expect(mockList).toHaveBeenCalledTimes(2);
});
it("aborts catalog requests when the admission check budget expires", async () => {
  jest.useFakeTimers();
  try {
    mockList.mockImplementation(({ signal }: { signal: AbortSignal }) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("Timeout")))));
    const check = checkHarnessMcpReadiness("example", ["primary.lookup"], auth);
    await jest.runAllTimersAsync();
    expect((await check)?.ready).toBe(false);
    expect(mockList).toHaveBeenCalledTimes(1);
  } finally { jest.useRealTimers(); }
});

it("bounds parallel catalog reads and preserves failures from any worker", async () => {
  const servers = Array.from({ length: 9 }, (_, i) => ({ _id: "sample" + i, enabled: true }));
  mockServers.mockReturnValue(servers);
  let active = 0;
  let peak = 0;
  mockList.mockImplementation(async ({ serverId }) => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return { tools: serverId === "sample6" ? [] : [{ name: "lookup" }] };
  });
  const result = await checkHarnessMcpReadiness("example", servers.map(s => s._id + ".lookup"), auth);
  expect(peak).toBe(4);
  expect(result?.ready).toBe(false);
});

it.each(["missing", "error"])("settles on a %s catalog without waiting for credentials or starting queued work", async failure => {
  const servers = Array.from({ length: 7 }, (_, i) => ({ _id: "catalog" + i, enabled: true }));
  mockServers.mockReturnValue(servers);
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  mockList.mockImplementation(async ({ serverId }) => {
    if (serverId !== "catalog1") await blocked;
    else if (failure === "error") throw new Error("private detail");
    return { tools: serverId === "catalog1" ? [] : [{ name: "lookup" }] };
  });
  try {
    const result = await checkHarnessMcpReadiness("example", servers.map(s => s._id + ".lookup"), auth);
    expect(result?.ready).toBe(false);
    expect(mockList.mock.calls.every(([arg]) => arg.signal.aborted)).toBe(true);
  } finally { release(); }
  await new Promise(resolve => setImmediate(resolve));
  expect(mockList).toHaveBeenCalledTimes(4);
});

it("enforces the shared deadline even for credential resolution that ignores abort", async () => {
  jest.useFakeTimers();
  try {
    mockList.mockImplementation(() => new Promise(() => {}));
    const check = checkHarnessMcpReadiness("example", ["primary.lookup"], auth);
    await jest.advanceTimersByTimeAsync(0);
    expect(mockList).toHaveBeenCalledTimes(1);
    const signal = mockList.mock.calls[0][0].signal;
    await jest.advanceTimersByTimeAsync(9_999);
    expect(signal.aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect((await check)?.ready).toBe(false);
    expect(signal.aborted).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  } finally { jest.useRealTimers(); }
});
