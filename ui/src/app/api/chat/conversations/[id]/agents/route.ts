import { a2aRegistryId, availableChatA2AAgents, chatA2AAgent, prepareChatA2AExecution, requireChatA2AUse } from "@/lib/chat-a2a.server";
import { chatDirectoryAvailable, findChatDirectoryAgents, listChatDirectoryAgents } from "@/lib/chat-agent-directory.server";
import { getCoordinationFeatures } from "@/lib/coordination/features.server";
import { coordinationPolicy, setCoordinationPolicy } from "@/lib/coordination/policy.server";
import { listHandoffs, stopHandoffs } from "@/lib/coordination/handoffs.server";
import { getSlimTeamActivity, listSlimTeamActivity, SLIM_ACTIVITY_TURN_ID } from "@/lib/coordination/slim-activity.server";
import { hasSlimTeammates, isSandboxTeammate, slimTeammateRuntimes } from "@/lib/coordination/slim-team.server";
import { NextRequest, NextResponse } from "next/server";

import { authorizeChatAgents, type ChatAgentsContext } from "./_access";

import { ApiError, withErrorHandler } from "@/lib/api-middleware";
import { findAgenticAppAssistantStream } from "@/lib/agentic-apps/assistant-stream";
import { AGENT_HANDLE_PATTERN, RESERVED_HANDLES, MAX_COORDINATION_AGENTS, type ChatCoordinationAgent, type SlimTeamRuntime } from "@/lib/chat-coordination";
import { isHarnessEngineConfigured } from "@/lib/harness-engine-proxy";
import { getHarnessConversationStatus, resolveHarnessGatewayTarget } from "@/lib/harness-gateway";
import { getCollection } from "@/lib/mongodb";
import { writeConversationParticipant } from "@/lib/rbac/conversation-participants";
import { requireAgentUsePermission } from "@/lib/rbac/openfga-agent-authz";
import { getAgentId } from "@/types/a2a";
import type { DynamicAgentConfig } from "@/types/dynamic-agent";
import type { Conversation } from "@/types/mongodb";

type Context = ChatAgentsContext;

async function authorize(request: NextRequest, context: Context) {
  return authorizeChatAgents(request, (await context.params).id);
}

export const GET = withErrorHandler(async (request: NextRequest, context: Context) => {
  const access = await authorize(request, context);
  if (access instanceof NextResponse) return access;
  const features = await getCoordinationFeatures();
  const available = features.enabled && isHarnessEngineConfigured();
  const slimTurnId = request.nextUrl.searchParams.get("slim_activity");
  const ownerSubject = available && features.activity && process.env.CAIPE_SLIM_TEAM_SOCKET &&
    access.canManage && !access.auth.isServiceAccount ? access.auth.subject : undefined;
  if (slimTurnId !== null) {
    if (!ownerSubject) throw new ApiError("Only this chat's owner can view Agent Handoff details.", 403);
    if (!SLIM_ACTIVITY_TURN_ID.test(slimTurnId)) throw new ApiError("Invalid chat turn ID", 400);
    const activity = await getSlimTeamActivity(access.conversation._id, ownerSubject, slimTurnId);
    if (!activity) throw new ApiError("Agent Handoff details were not found", 404);
    const denials = await Promise.all(activity.contributions.map(({ agentId }) => requireAgentUsePermission({ ...access.auth, agentId })));
    const denial = denials.find(Boolean);
    if (denial) return denial;
    const contributions = activity.contributions.map(({ handle, role, runtime, result, actorCreated, receivedFrom }) =>
      ({ handle, result, actorCreated, receivedFrom, ...(role && { role }), ...(runtime && { runtime }) }));
    return NextResponse.json({
      success: true, data: contributions, events: activity.events,
      ...(activity.replies && { replies: activity.replies }), ...(activity.unavailable && { unavailable: activity.unavailable }),
    },
      { headers: { "Cache-Control": "no-store" } });
  }
  const skill = request.nextUrl.searchParams.get("skill");
  const directory = request.nextUrl.searchParams.get("directory") === "skills";
  if (skill !== null || directory) {
    if (!available || !access.canManage) throw new ApiError("Only the chat owner can find teammates for this chat.", 403);
    // Sandbox teammates are not offered while the administrator has them turned off.
    const offered = ({ id }: { id: string }) => features.sandbox || !isSandboxTeammate(id);
    const withRuntime = <T extends { id: string }>(agents: T[]): (T & { runtime?: SlimTeamRuntime })[] => {
      const runtimes = slimTeammateRuntimes(agents.map(({ id }) => ({ agent_id: id })));
      return agents.map(agent => runtimes[agent.id] ? { ...agent, runtime: runtimes[agent.id] } : agent);
    };
    const data = skill === null
      ? { agents: withRuntime((await listChatDirectoryAgents(access.auth, request.signal)).filter(offered)) }
      : { matches: withRuntime((await findChatDirectoryAgents(access.auth, access.conversation, skill, request.signal)).filter(offered)) };
    return NextResponse.json({ success: true, data }, { headers: { "Cache-Control": "no-store" } });
  }
  const members = access.conversation.coordination_agents ?? [];
  const remoteAgents = features.enabled
    ? (await availableChatA2AAgents(access.auth)).filter(agent => features.sandbox || !isSandboxTeammate(agent._id))
    : [];
  return NextResponse.json({ success: true, data: {
    agents: members,
    enabled: features.enabled,
    team_available: features.team,
    activity_available: features.activity,
    can_manage: features.enabled && access.canManage,
    available,
    directory_available: available && access.canManage && chatDirectoryAvailable(),
    mode: features.team ? (await coordinationPolicy(access.conversation._id))?.mode ?? "mentions" : "mentions",
    remote_agents: remoteAgents,
    handoffs: await listHandoffs(access.conversation._id),
    slim_team_available: available && features.team && hasSlimTeammates(members),
    sandbox_available: available && features.sandbox,
    // Members and the agents this user may add, so the add dialog can say what runs each one.
    runtimes: slimTeammateRuntimes([...members, ...remoteAgents.map(agent => ({ agent_id: agent._id }))]),
    ...(ownerSubject && { slim_activity: await listSlimTeamActivity(access.conversation._id, { ...access.auth, subject: ownerSubject }, getAgentId(access.conversation)) }),
  } }, { headers: { "Cache-Control": "no-store" } });
});

export const POST = withErrorHandler(async (request: NextRequest, context: Context) => {
  const access = await authorize(request, context);
  if (access instanceof NextResponse) return access;
  const features = await getCoordinationFeatures();
  if (!features.enabled) throw new ApiError("Agent Coordination is disabled by the administrator", 403);
  if (!access.canManage) throw new ApiError("Only this chat's owner can add coordination agents to an interactive web chat.", 403);
  if (!isHarnessEngineConfigured()) throw new ApiError("Harness Engine must be configured to attach chat agents.", 503);
  let body: unknown;
  try { body = await request.json(); } catch { throw new ApiError("Invalid request body", 400); }
  const { agent_id: agentId, handle } = (body ?? {}) as Record<string, unknown>;
  if (typeof agentId !== "string" || !/^[A-Za-z0-9._-]{1,192}$/.test(agentId) ||
      typeof handle !== "string" || !AGENT_HANDLE_PATTERN.test(handle) || RESERVED_HANDLES.has(handle)) {
    throw new ApiError("Choose an agent and a unique handle of 2–32 lowercase letters, numbers or hyphens, starting with a letter. The handle primary is reserved.", 400);
  }
  if (!features.sandbox && isSandboxTeammate(agentId)) {
    throw new ApiError("Sandbox teammates are turned off by the administrator.", 403);
  }
  const { auth, conversation } = access;
  const remote = a2aRegistryId(agentId) !== null;
  const remoteAgent = remote ? await chatA2AAgent(agentId) : null;
  if (remote && !remoteAgent) throw new ApiError("Remote A2A agent is unavailable", 409);
  const denied = remote ? await requireChatA2AUse(auth, agentId) : await requireAgentUsePermission({ ...auth, agentId });
  if (denied) return denied;
  const agent = remoteAgent ?? await (await getCollection<DynamicAgentConfig>("dynamic_agents")).findOne({ _id: agentId });
  if (!agent || !agent.enabled) throw new ApiError("This agent is unavailable.", 409);
  if (findAgenticAppAssistantStream(agentId)) throw new ApiError("App assistants cannot join as coordination agents yet.", 409);
  if (getAgentId(conversation) === agentId) throw new ApiError("This agent is already the primary agent.", 409);
  const primaryId = getAgentId(conversation);
  if (!primaryId) throw new ApiError("This chat has no primary agent.", 409);
  const primaryTarget = await resolveHarnessGatewayTarget(primaryId, { subject: auth.subject, conversationId: conversation._id });
  if (primaryTarget instanceof NextResponse) return primaryTarget;
  if (primaryTarget.kind !== "harness_engine") throw new ApiError("Migrate this conversation to Harness Engine before adding agents. Its existing runtime and history have been preserved.", 409);
  const statusResponse = await getHarnessConversationStatus(auth, { agentId: primaryId, conversationId: conversation._id });
  if (statusResponse) {
    if (!statusResponse.ok) return statusResponse;
    const status = (await statusResponse.json()).data?.status;
    if (status && status !== "idle") throw new ApiError("Finish or stop the current response before adding an agent.", 409);
  }

  if (remote) await prepareChatA2AExecution(agentId, auth);

  const membership: ChatCoordinationAgent = {
    agent_id: agentId, handle, name: agent.name, added_at: new Date().toISOString(), added_by: auth.subject,
  };
  const conversations = await getCollection<Conversation>("conversations");
  // The conditional write bounds membership and prevents both handle and agent
  // duplicates under concurrent requests, without replacing the primary agent.
  const result = await conversations.updateOne({
    _id: conversation._id, deleted_at: null,
    [`coordination_agents.${MAX_COORDINATION_AGENTS - 1}`]: { $exists: false },
    coordination_agents: { $not: { $elemMatch: { $or: [{ agent_id: agentId }, { handle }] } } },
  }, { $push: { coordination_agents: membership }, $set: { updated_at: new Date() } });
  if (!result.modifiedCount) throw new ApiError("This agent or handle is already in the chat, or the chat has reached its limit of eight additional agents. Refresh the list and try again.", 409);
  try {
    await writeConversationParticipant(conversation._id, agentId);
  } catch (error) {
    // Membership without its participant tuple would be refused at team
    // admission, so undo the join instead of leaving a half-joined teammate.
    await conversations.updateOne(
      { _id: conversation._id },
      { $pull: { coordination_agents: { agent_id: agentId, added_at: membership.added_at } } },
    );
    console.error("[chat-agents] participant write failed", { conversationId: conversation._id, agentId, error });
    throw new ApiError("Could not add this agent right now. Try again.", 503, "PARTICIPANT_WRITE_FAILED");
  }
  return NextResponse.json({ success: true, data: membership }, { status: 201 });
});

export const PATCH = withErrorHandler(async (request: NextRequest, context: Context) => {
  const access = await authorize(request, context);
  if (access instanceof NextResponse) return access;
  if (!access.canManage) throw new ApiError("Only the chat owner can change coordination mode", 403);
  const body = await request.json();
  if (body.action === "stop") {
    await stopHandoffs(access.auth, access.conversation);
    return NextResponse.json({ success: true });
  }
  if (body.mode === "automatic") {
    if (!(await getCoordinationFeatures()).team) return NextResponse.json({ success: true });
    if (!access.conversation.coordination_agents?.length) return NextResponse.json({ success: true });
    const current = await coordinationPolicy(access.conversation._id);
    if (current?.mode === "team" && current.owner === access.auth.subject && current.sessionId && current.expiresAt > new Date()) return NextResponse.json({ success: true });
    body.mode = "team";
  }
  if (!["mentions", "team"].includes(body.mode)) throw new ApiError("Choose a coordination mode", 400);
  if (body.mode === "team" && !(await getCoordinationFeatures()).team) throw new ApiError("Team handoffs are disabled by the administrator", 403);
  if (body.mode === "team" && (!isHarnessEngineConfigured() || !access.conversation.coordination_agents?.length)) {
    throw new ApiError("Add a joined agent before enabling team coordination", 409);
  }
  await setCoordinationPolicy(request, access.conversation._id, access.auth.subject!, body.mode);
  return NextResponse.json({ success: true });
});
