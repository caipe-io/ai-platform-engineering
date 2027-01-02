/** @jest-environment node */

import { NextRequest } from "next/server";

import { writeOpenFgaTuples } from "@/lib/rbac/openfga";

import { POST } from "../route";

const findOne = jest.fn();
jest.mock("@/lib/mongodb", () => ({
  isMongoDBConfigured: true,
  getCollection: async () => ({ findOne }),
}));
jest.mock("@/lib/api-middleware", () => ({
  getAuthFromBearerOrSession: async () => ({
    user: { email: "example-service@example.test" },
    session: { authMethod: "bearer", sub: "example-service", isServiceAccount: true },
  }),
  validateRequired: jest.fn(),
  withErrorHandler: (handler: unknown) => handler,
  successResponse: (data: unknown, status: number) => Response.json({ success: true, data }, { status }),
}));
jest.mock("@/lib/rbac/openfga-agent-authz", () => ({ requireAgentUsePermission: async () => null }));
jest.mock("@/lib/rbac/openfga", () => ({ writeOpenFgaTuples: jest.fn() }));
jest.mock("@/lib/rbac/conversation-implicit-authz", () => ({}));
jest.mock("@/lib/conversation-owner-identity", () => ({}));

const request = () => POST(new NextRequest("https://example.test/api/chat/conversations", {
  method: "POST",
  headers: { "X-CAIPE-Verify-Slack-Thread-Agent": "1" },
  body: JSON.stringify({
    title: "Example thread", client_type: "slack", owner_id: "U123",
    idempotency_key: "1700000000.000200", agent_id: "example-owner", metadata: { channel_id: "C123" },
  }),
}), {});

beforeEach(() => jest.clearAllMocks());

it.each([
  { channel_id: "C123", thread_owner_agent_id: "example-new-owner" },
  { channel_id: "C999", thread_owner_agent_id: "example-owner" },
])("rejects an outdated or mismatched thread before granting the service account write access", async (metadata) => {
  findOne.mockResolvedValueOnce({ _id: "example-thread", client_type: "slack", metadata });

  expect((await request()).status).toBe(409);
  expect(writeOpenFgaTuples).not.toHaveBeenCalled();
});

it("reopens the matching thread under the selected execution identity", async () => {
  findOne.mockResolvedValueOnce({
    _id: "example-thread", client_type: "slack",
    metadata: { channel_id: "C123", thread_owner_agent_id: "example-owner" },
  });

  const response = await request();
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ data: { created: false } });
  expect(writeOpenFgaTuples).toHaveBeenCalledWith({
    writes: [{ user: "service_account:example-service", relation: "writer", object: "conversation:example-thread" }],
    deletes: [],
  });
});
