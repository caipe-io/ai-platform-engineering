/** @jest-environment node */

import { NextRequest } from "next/server";

import { getCollection } from "@/lib/mongodb";

import { POST } from "../route";

jest.mock("@/lib/mongodb", () => ({ getCollection: jest.fn() }));

const findOne = jest.fn();
const slackCredential = "s".repeat(43);
const webexCredential = "w".repeat(43);

function lookup(credential = slackCredential) {
  return POST(new NextRequest("https://example.test/api/internal/messaging/slack-thread-agent", {
    method: "POST",
    headers: { "X-CAIPE-Messaging-Token": credential },
    body: JSON.stringify({ channel_id: "C123", thread_ts: "1700000000.000200" }),
  }), {});
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.replaceProperty(process, "env", {
    ...process.env,
    SLACK_MESSAGING_INTERNAL_TOKEN: slackCredential,
    WEBEX_MESSAGING_INTERNAL_TOKEN: webexCredential,
  });
  jest.mocked(getCollection).mockResolvedValue({ findOne } as never);
});

afterEach(() => jest.restoreAllMocks());

it.each([["", 401], [webexCredential, 403]])("requires the Slack bot credential", async (token, status) => {
  expect((await lookup(token)).status).toBe(status);
  expect(getCollection).not.toHaveBeenCalled();
});

it("looks up an active Slack thread by both channel and timestamp and returns only its agent", async () => {
  findOne.mockResolvedValueOnce({
    metadata: { thread_owner_agent_id: "example-owner" },
    participants: [{ type: "agent", id: "example-initial" }],
  });
  const response = await lookup();
  expect(await response.json()).toEqual({ success: true, data: { agent_id: "example-owner" } });
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(findOne).toHaveBeenCalledWith({
    client_type: "slack",
    idempotency_key: "1700000000.000200",
    "metadata.channel_id": "C123",
    deleted_at: null,
  }, { projection: { "metadata.thread_owner_agent_id": 1, participants: 1 } });
});

it("uses the stored participant on a thread created before ownership was recorded", async () => {
  findOne.mockResolvedValueOnce({ participants: [{ type: "agent", id: "example-initial" }] });
  expect(await (await lookup()).json()).toMatchObject({ data: { agent_id: "example-initial" } });
});
