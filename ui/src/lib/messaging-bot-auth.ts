import { createHash, timingSafeEqual } from "node:crypto";

import { ApiError } from "@/lib/api-error";

export type MessagingProvider = "slack" | "webex";

function tokenDigest(token: string | null | undefined): Buffer | null {
  if (!token || !/^[A-Za-z0-9_-]{43,128}$/.test(token)) return null;
  return createHash("sha256").update(token).digest();
}

/** Authenticate the connector independently of its forwarded execution token. */
export function requireMessagingBot(request: Request): MessagingProvider {
  const presented = tokenDigest(request.headers.get("X-CAIPE-Messaging-Token"));
  const slack = tokenDigest(process.env.SLACK_MESSAGING_INTERNAL_TOKEN);
  const webex = tokenDigest(process.env.WEBEX_MESSAGING_INTERNAL_TOKEN);
  const isSlack = presented && slack && timingSafeEqual(presented, slack);
  const isWebex = presented && webex && timingSafeEqual(presented, webex);
  if (isSlack && !isWebex) return "slack";
  if (isWebex && !isSlack) return "webex";
  throw new ApiError("Messaging bot credential required", 401);
}
