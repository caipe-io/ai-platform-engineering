import type { NextRequest } from "next/server";

import { ApiError, successResponse, withErrorHandler } from "@/lib/api-middleware";
import { decidePlatformBotPromptChange, requirePlatformMcpEnabled } from "@/lib/platform-changes.server";
import { platformJsonBody } from "@/lib/platform-http.server";
import type { SlackReviewThread } from "@/lib/platform-mcp/bot-chat.server";
import { BOT_CONFIRMATION_CODE } from "@/lib/platform-mcp/review";
import { PLATFORM_RESOURCE_ID_PATTERN } from "@/lib/platform-resource-id";

export const POST = withErrorHandler(async (request: NextRequest) => {
  requirePlatformMcpEnabled();
  const { surface, conversation_id, confirmation_code, decision, slack_thread } = await platformJsonBody(request.clone(), 4 * 1024);
  if ((surface !== "slack" && surface !== "webex") ||
      (decision !== "approve" && decision !== "reject") ||
      typeof conversation_id !== "string" || !PLATFORM_RESOURCE_ID_PATTERN.test(conversation_id) ||
      typeof confirmation_code !== "string" || !BOT_CONFIRMATION_CODE.test(confirmation_code)) {
    throw new ApiError("Use the confirmation code from the proposal in the original thread.", 400);
  }
  let slackThread: SlackReviewThread | undefined;
  if (slack_thread !== undefined) {
    const { channel_id, thread_ts } = (slack_thread ?? {}) as Partial<SlackReviewThread>;
    if (surface !== "slack" || typeof channel_id !== "string" || !/^[CGD][A-Z\d]{1,40}$/.test(channel_id) ||
        typeof thread_ts !== "string" || !/^\d{1,20}\.\d{6}$/.test(thread_ts)) {
      throw new ApiError("Use this button in the original Slack thread.", 400);
    }
    slackThread = { channel_id, thread_ts };
  }
  const result = await decidePlatformBotPromptChange(request, surface, conversation_id, confirmation_code, decision, slackThread);
  const response = successResponse(result);
  response.headers.set("Cache-Control", "no-store");
  return response;
});
