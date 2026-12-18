/** @jest-environment node */
import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";

import { ApiError } from "@/lib/api-error";
import { platformMcpRequestIdentity } from "@/lib/platform-mcp/request-identity.server";
import { POST } from "../route";

const mockAuth = jest.fn();
const mockFindTurn = jest.fn();
const mockGetConfig = jest.fn();
const mockAdmin = jest.fn();
const mockVisible = jest.fn();
const mockGetCollection = jest.fn();
const mockHelperEnabled = jest.fn();

jest.mock("@/lib/api-middleware", () => ({
  ApiError: jest.requireActual("@/lib/api-error").ApiError,
  getAuthFromBearerOrSession: (...args: unknown[]) => mockAuth(...args),
  withErrorHandler: (handler: (request: NextRequest) => Promise<Response>) => async (request: NextRequest) => {
    try {
      return await handler(request);
    } catch (error) {
      if (error instanceof ApiError) {
        return NextResponse.json({ error: error.message }, { status: error.statusCode });
      }
      throw error;
    }
  },
}));
jest.mock("@/app/api/admin/platform-config/route", () => ({
  GET: (...args: unknown[]) => mockGetConfig(...args),
}));
jest.mock("@/lib/agent-catalog-visibility", () => ({
  filterVisibleCatalogAgents: (...args: unknown[]) => mockVisible(...args),
}));
jest.mock("@/lib/config", () => ({ getConfig: () => "Example" }));
jest.mock("@/lib/platform-helper-history.server", () => ({
  redactHelperText: (value: string, secret: string) => value.replaceAll(secret, "[redacted]"),
}));
jest.mock("@/lib/platform-mcp/config", () => ({ platformMcpOrigin: () => "https://example.test" }));
jest.mock("@/lib/platform-mcp/helper-settings.server", () => ({
  ...jest.requireActual("@/lib/platform-mcp/helper-settings.server"),
  readPlatformHelperEnabled: (...args: unknown[]) => mockHelperEnabled(...args),
}));
jest.mock("@/lib/rbac/platform-admin", () => ({ hasOrganizationAdmin: (...args: unknown[]) => mockAdmin(...args) }));
jest.mock("@/lib/mongodb", () => ({ getCollection: (name: string) => mockGetCollection(name) }));

const bearer = "example-browser-token";
const ticket = "a".repeat(64);
const identity = {
  user: { email: "example@example.test", role: "user" },
  session: { sub: "example", authMethod: "bearer", principalType: "oidc_user", isAuthorized: true, authorizedParty: "example-ui" },
};
const activePage = "/admin/configuration/defaults";
const originalEnv = process.env;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

function inspect(extraHeaders: Record<string, string> = {}, body?: object) {
  return POST(new NextRequest("https://example.test/api/platform/helper/page", {
    method: "POST",
    headers: { Authorization: `Bearer ${bearer}`, "X-Caipe-Helper-Turn": ticket, ...extraHeaders },
    ...(body && { body: JSON.stringify(body) }),
  }), undefined);
}

beforeEach(() => {
  jest.resetAllMocks();
  process.env = { ...originalEnv, OIDC_CLIENT_ID: "example-ui" };
  mockAuth.mockResolvedValue(identity);
  mockHelperEnabled.mockResolvedValue(true);
  mockFindTurn.mockResolvedValue({ page_id: activePage });
  mockAdmin.mockResolvedValue(true);
  mockGetConfig.mockImplementation(async (request: NextRequest) => {
    expect(platformMcpRequestIdentity(request)).toBe(identity);
    expect(request.nextUrl.pathname).toBe("/api/admin/platform-config");
    return NextResponse.json({ data: {
      default_agent_id: "example-agent", schedule_editor_agent_id: "hidden-agent",
      platform_llm: { id: "example-model", provider: "example-provider", secret: "ignore-model-secret" },
      platform_helper_available: true, platform_helper_enabled: true, platform_helper_retention_days: 120,
      arbitrary: { secret: "ignore-config-secret" },
    } });
  });
  const agents = [
    { _id: "example-agent", name: "Example agent", secret: "ignore-agent-secret" },
    { _id: "hidden-agent", name: "Hidden agent", secret: "ignore-hidden-secret" },
  ];
  mockVisible.mockResolvedValue([agents[0]]);
  mockGetCollection.mockImplementation((name: string) => name === "platform_helper_turn_tickets"
    ? { findOneAndUpdate: mockFindTurn }
    : { find: () => ({ project: () => ({ toArray: async () => agents }) }) });
});

afterEach(() => { process.env = originalEnv; });

it("describes the allowed Admin Defaults controls and only screened saved values for the admitted page", async () => {
  const response = await inspect({}, { page_id: "/workflows" });
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const data = await response.json();
  expect(data).toMatchObject({ page: "Admin / Defaults", details_available: true, fields: [
    { label: "Show the Example helper", current: "On", allowed: expect.stringContaining("On or Off") },
    { label: "Helper chat expiry (days)", current: "120", allowed: "A positive whole number of days." },
    { label: "Agent for new chats", current: "Example agent" },
    { label: "Agent for schedule editing", current: "Selected agent unavailable" },
    { label: "Model (Platform LLM)", current: "example-model (example-provider)" },
    { label: "Agentic App (Assistant connection guidance)" },
  ] });
  expect(JSON.stringify(data)).not.toMatch(/ignore-|hidden-agent|Hidden agent|https:\/\//);
  expect(mockFindTurn).toHaveBeenCalledWith(expect.objectContaining({
    _id: digest(ticket), bearer_hash: digest(bearer), subject: identity.session.sub,
    admitted_at: { $type: "date" }, expires_at: { $gt: expect.any(Date) },
  }), { $inc: { page_queries: 1 } });
});

it("returns just the canonical page label when detailed controls are unsupported", async () => {
  mockFindTurn.mockResolvedValue({ page_id: "/workflows" });
  const response = await inspect({}, { page_id: activePage });
  expect(await response.json()).toEqual({ page: "Workflows", details_available: false });
  expect(mockGetConfig).not.toHaveBeenCalled();
});

it("requires an admitted browser turn and organization admin before reading the defaults", async () => {
  expect((await inspect({ "X-Caipe-Helper-Turn": "invalid" })).status).toBe(404);
  expect(mockFindTurn).not.toHaveBeenCalled();
  mockFindTurn.mockResolvedValueOnce(null);
  expect((await inspect()).status).toBe(404);
  mockAdmin.mockResolvedValue(false);
  expect((await inspect()).status).toBe(403);
  expect(mockGetConfig).not.toHaveBeenCalled();
});

it("preserves the canonical platform-config read restriction", async () => {
  mockGetConfig.mockResolvedValue(NextResponse.json({}, { status: 403 }));
  expect((await inspect()).status).toBe(403);
  expect(mockGetCollection).not.toHaveBeenCalledWith("dynamic_agents");
});

it("denies current page details when the helper is disabled", async () => {
  mockHelperEnabled.mockResolvedValue(false);
  expect((await inspect()).status).toBe(404);
  expect(mockFindTurn).not.toHaveBeenCalled();
});
