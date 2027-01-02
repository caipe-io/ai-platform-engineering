/** @jest-environment node */

import { NextRequest } from "next/server";
import { POST } from "../route";

const mockSession = jest.fn();
const mockFind = jest.fn();
jest.mock("@/lib/api-middleware", () => ({
  ...jest.requireActual("@/lib/api-middleware"),
  getAuthFromBearerOrSession: async () => ({ session: mockSession() }),
}));
jest.mock("@/lib/mongodb", () => ({ getCollection: async () => ({ findOne: mockFind }), isMongoDBConfigured: true }));

const bot = { authMethod: "bearer", isServiceAccount: true, serviceAccountClientId: process.env.KEYCLOAK_BOT_CLIENT_ID || "caipe-slack-bot" };
const thread = { workspaceId: "primary", channelId: "CEXAMPLE", threadTs: "123.45" };
const metadata = { channel_id: "CEXAMPLE", thread_ts: "123.45", workspace_id: "primary" };
const stored = { client_type: "slack", metadata, participants: [{ type: "agent", id: "example" }] };
const lookup = (data = thread) => POST(new NextRequest("https://example.test/api/integrations/slack/thread-owner", {
  method: "POST", body: JSON.stringify(data),
}), undefined);

beforeEach(() => {
  jest.clearAllMocks();
  mockSession.mockReturnValue(bot);
  mockFind.mockResolvedValue(stored);
});

it("returns only the stored agent or a definitive absence for the connector", async () => {
  expect((await (await lookup()).json()).data).toEqual({ agentId: "example" });
  expect(mockFind).toHaveBeenCalledWith({ idempotency_key: "123.45" }, expect.anything());
  mockFind.mockResolvedValueOnce(null);
  expect((await (await lookup()).json()).data).toEqual({ agentId: null });
});

it.each([{ authMethod: "session" }, { isServiceAccount: false }, { serviceAccountClientId: "other" }])(
  "denies non-connector credentials %j before reading the thread", async change => {
    mockSession.mockReturnValue({ ...bot, ...change });
    expect((await lookup()).status).toBe(403);
    expect(mockFind).not.toHaveBeenCalled();
  },
);

it.each([
  { deleted_at: new Date() }, { source: "autonomous" }, { client_type: "webui" }, { participants: [] },
  { metadata: { ...metadata, channel_type: "dm" } },
  { metadata: { ...metadata, workspace_id: "secondary" } }, { metadata: { ...metadata, channel_id: "COTHER" } },
  { metadata: { ...metadata, thread_owner_agent_id: "other" } },
])("fails closed for a conflicting thread %j", async change => {
  mockFind.mockResolvedValue({ ...stored, ...change });
  expect((await lookup()).status).toBe(403);
});
