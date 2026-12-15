import { z } from "zod";

import { ApiError, successResponse, withErrorHandler } from "@/lib/api-middleware";
import { validateBearerJWT } from "@/lib/jwt-validation";
import { requireMessagingBot } from "@/lib/messaging-bot-auth";
import { requireAgentUsePermission } from "@/lib/rbac/openfga-agent-authz";
import { checkSlackChannelAccess } from "@/lib/rbac/slack-channel-rebac";
import { checkWebexSpaceAccess } from "@/lib/rbac/webex-space-rebac";
import { requireAvailableWebexBotPolicy } from "@/lib/webex-bot-policy";

const id = z.string().trim().min(1).max(256).regex(/^[A-Za-z0-9._-]+$/);
const webexInvocation = z.strictObject({
  provider: z.literal("webex"), workspace_id: id, space_id: id, bot_id: id, agent_id: id,
});
const invocation = z.discriminatedUnion("provider", [
  z.strictObject({ provider: z.literal("slack"), workspace_id: id, channel_id: id, agent_id: id }),
  webexInvocation,
]);

function requireBotClient(authorizedParty: string | undefined, provider: "slack" | "webex"): void {
  const slack = process.env.KEYCLOAK_BOT_CLIENT_ID?.trim() || "caipe-slack-bot";
  const webex = process.env.KEYCLOAK_WEBEX_BOT_CLIENT_ID?.trim() || "caipe-webex-bot";
  const expected = provider === "slack" ? slack : webex;
  if (authorizedParty !== expected || slack === webex || expected === process.env.OIDC_CLIENT_ID?.trim()) {
    throw new ApiError("Messaging bot access required", 403);
  }
}

export const POST = withErrorHandler(async (request) => {
  const provider = requireMessagingBot(request);
  const authorization = request.headers.get("Authorization");
  if (!authorization?.startsWith("Bearer ")) {
    throw new ApiError("Messaging bot authentication required", 401);
  }

  // The connector credential stays with the bot. The exchange token binds
  // the provider and identifies the execution subject for the agent check.
  const identity = await validateBearerJWT(authorization.slice(7), { primaryOnly: true }).catch(() => {
    throw new ApiError("Messaging bot authentication required", 401);
  });
  const parsed = invocation.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    throw new ApiError("Invalid messaging invocation", 400);
  }

  const target = parsed.data;
  if (target.provider !== provider) {
    throw new ApiError("Messaging bot access required", 403);
  }
  requireBotClient(identity.authorizedParty, target.provider);
  const resource = { type: "agent" as const, id: target.agent_id };
  const grant = target.provider === "slack"
    ? await checkSlackChannelAccess({
        workspace_id: target.workspace_id,
        channel_id: target.channel_id,
        resource,
        action: "use",
      })
    : await checkWebexGrant(target, resource);

  const denial = grant.allowed
    ? await requireAgentUsePermission({
      subject: identity.sub,
      isServiceAccount: identity.isServiceAccount,
      agentId: target.agent_id,
    })
    : null;
  if (denial && denial.status !== 403) {
    return denial;
  }
  const response = successResponse(denial
    ? { ...grant, allowed: false, reason: "agent_access_denied" }
    : grant);
  response.headers.set("Cache-Control", "no-store");
  return response;
});

async function checkWebexGrant(
  target: z.infer<typeof webexInvocation>,
  resource: { type: "agent"; id: string },
) {
  const bot = await requireAvailableWebexBotPolicy(target.bot_id);
  if (bot.spaces.accessMode === "disabled") {
    throw new ApiError("Messaging bot access required", 403);
  }
  return checkWebexSpaceAccess({
    bot_id: bot.id,
    workspace_id: target.workspace_id,
    space_id: target.space_id,
    resource,
    action: "use",
  });
}
