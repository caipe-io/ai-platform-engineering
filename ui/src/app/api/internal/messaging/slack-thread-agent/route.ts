import { z } from "zod";

import { ApiError, successResponse, withErrorHandler } from "@/lib/api-middleware";
import { requireMessagingBot } from "@/lib/messaging-bot-auth";
import { getCollection } from "@/lib/mongodb";
import { slackThreadAgent } from "@/lib/slack-thread-agent";
import type { Conversation } from "@/types/mongodb";

const lookup = z.strictObject({
  channel_id: z.string().min(1).max(128).regex(/^[A-Za-z0-9]+$/),
  thread_ts: z.string().regex(/^\d{1,20}\.\d{1,9}$/),
});

export const POST = withErrorHandler(async (request) => {
  if (requireMessagingBot(request) !== "slack") {
    throw new ApiError("Slack bot access required", 403);
  }

  const parsed = lookup.safeParse(await request.json().catch(() => null));
  if (!parsed.success) throw new ApiError("Invalid Slack thread lookup", 400);

  const conversations = await getCollection<Conversation>("conversations");
  const existing = await conversations.findOne(
    {
      client_type: "slack",
      idempotency_key: parsed.data.thread_ts,
      "metadata.channel_id": parsed.data.channel_id,
      deleted_at: null,
    },
    { projection: { "metadata.thread_owner_agent_id": 1, participants: 1 } },
  );
  const agent = existing ? slackThreadAgent(existing) : null;
  if (existing && !agent) throw new ApiError("Slack thread has no recorded agent", 409);

  const response = successResponse({ agent_id: agent });
  response.headers.set("Cache-Control", "no-store");
  return response;
});
