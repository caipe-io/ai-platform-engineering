import { z } from "zod";
import { ApiError } from "@/lib/api-error";
import { a2aRegistryId, availableChatA2AAgents } from "@/lib/chat-a2a.server";
import type { ChatDirectoryAgent, ChatDirectoryMatch } from "@/lib/chat-coordination";
import type { AuthResult } from "@/lib/da-proxy";
import { getCollection } from "@/lib/mongodb";
import { readBodyWithLimit } from "@/lib/request-body";
import type { RemoteAgentRegistryEntry } from "@/types/dynamic-agent";
import type { Conversation } from "@/types/mongodb";

const approvalsSchema = z.record(z.string().regex(/^remote-[a-z0-9-]+$/), z.string().regex(/^[a-zA-Z0-9]{20,128}$/));
const recordSchema = z.object({
  skills: z.array(z.object({ name: z.string() })).default([]),
  locators: z.array(z.object({ urls: z.array(z.string()) })).default([]),
});

function directoryConfig() {
  const rawUrl = process.env.AGNTCY_DIRECTORY_URL;
  const rawApprovals = process.env.AGNTCY_DIRECTORY_APPROVALS;
  if (!rawUrl || !rawApprovals) return null;
  try {
    const url = new URL(rawUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search ||
        url.hash || url.pathname !== "/") return null;
    const approvals = new Map(Object.entries(approvalsSchema.parse(JSON.parse(rawApprovals))));
    return approvals.size ? { url, approvals } : null;
  } catch {
    return null;
  }
}

export function chatDirectoryAvailable(): boolean {
  return directoryConfig() !== null;
}

/** The approved Directory record CID for a chat agent id, or null when it is not approved. */
export function approvedDirectoryCid(agentId: string): string | null {
  const registryId = a2aRegistryId(agentId);
  return (registryId && directoryConfig()?.approvals.get(registryId)) || null;
}

function normalizeSkill(value: string): string {
  return value.toLowerCase().replace(/[\/_-]+/g, " ").replace(/\s+/g, " ").trim();
}

async function readDirectoryRecord(url: URL, cid: string, signal: AbortSignal) {
  const endpoint = new URL(`/v1/agents/${cid}/export?format=oasf`, url);
  try {
    const response = await fetch(endpoint, { cache: "no-store", redirect: "error", signal });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error("Directory export failed");
    const body = await readBodyWithLimit(response, 256 * 1024);
    if (!body) throw new Error("Directory record exceeds the size limit");
    return recordSchema.parse(JSON.parse(new TextDecoder().decode(body)));
  } catch {
    throw new ApiError("Could not search Agent Directory. Try again.", 502, "DIRECTORY_UNAVAILABLE");
  }
}

export async function listChatDirectoryAgents(
  auth: AuthResult,
  signal: AbortSignal,
  excludedAgentIds: ReadonlySet<string> = new Set(),
): Promise<ChatDirectoryAgent[]> {
  const config = directoryConfig();
  if (!config) throw new ApiError("Agent Directory is not configured.", 503, "DIRECTORY_UNAVAILABLE");
  const candidates = new Map((await availableChatA2AAgents(auth)).flatMap(agent => {
    const id = a2aRegistryId(agent._id);
    return id && config.approvals.has(id) && !excludedAgentIds.has(agent._id) ? [[id, agent] as const] : [];
  }));
  if (!candidates.size) return [];

  const entries = await (await getCollection<RemoteAgentRegistryEntry & { enabled?: boolean }>("remote_agents")).find(
    { _id: { $in: [...candidates.keys()] }, enabled: { $ne: false } },
    { projection: { endpoint: 1 } },
  ).toArray();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
  const agents: ChatDirectoryAgent[] = [];
  for (let i = 0; i < entries.length; i += 6) {
    const batch = await Promise.all(entries.slice(i, i + 6).map(async entry => {
      const cid = config.approvals.get(entry._id);
      const agent = candidates.get(entry._id);
      if (!cid || !agent || typeof entry.endpoint !== "string") return null;
      const endpoint = entry.endpoint.replace(/\/$/, "");
      const record = await readDirectoryRecord(config.url, cid, deadline);
      // A Directory record can describe an approved agent. The registry still owns its invocation endpoint.
      if (!record?.locators.some(locator => locator.urls.some(url => url.replace(/\/$/, "") === endpoint))) return null;
      const skills = [...new Set(record.skills.map(skill => skill.name.trim()))].filter(Boolean);
      return skills.length ? { id: agent._id, name: agent.name, skills } : null;
    }));
    agents.push(...batch.filter(agent => agent !== null));
  }
  return agents.sort((a, b) => a.name.localeCompare(b.name));
}

export async function findChatDirectoryAgents(
  auth: AuthResult,
  conversation: Conversation,
  skill: string,
  signal: AbortSignal,
): Promise<ChatDirectoryMatch[]> {
  const query = normalizeSkill(skill);
  if (query.length < 2 || skill.length > 128) {
    throw new ApiError("Enter a skill name or OASF skill path.", 400, "INVALID_DIRECTORY_SKILL");
  }
  const joined = new Set(conversation.coordination_agents?.map(member => member.agent_id));
  const agents = await listChatDirectoryAgents(auth, signal, joined);
  return agents.flatMap(agent => {
    const skill = agent.skills.find(name => normalizeSkill(name).includes(query));
    return skill ? [{ id: agent.id, name: agent.name, skill }] : [];
  });
}
