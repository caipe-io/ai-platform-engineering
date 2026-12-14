"use client";

import { useCallback, useEffect, useState } from "react";
import { useChatStore } from "@/store/chat-store";
import type { ChatCoordinationAgent, ChatDirectoryAgent, SlimTeamActivityDetails, SlimTeamActivitySummary, SlimTeamRuntime } from "@/lib/chat-coordination";
import type { DynamicAgentConfig } from "@/types/dynamic-agent";

export interface ChatHandoff { _id: string; handle: string; status: string; lastError?: string; runId?: string; targetAgentId: string; root?: string; summary?: boolean; message?: string; stopRequested?: boolean; }

export interface ChatCoordination {
  enabled?: boolean;
  teamAvailable?: boolean;
  /** A message that starts with @team can run this chat's SLIM team. */
  slimTeamAvailable?: boolean;
  /** What runs each SLIM teammate, by agent id. */
  runtimes?: Record<string, SlimTeamRuntime>;
  /** The administrator allows sandbox teammates. */
  sandboxAvailable?: boolean;
  activityAvailable?: boolean;
  mode?: "mentions" | "team";
  handoffs?: ChatHandoff[];
  slimActivity?: SlimTeamActivitySummary[];
  loadSlimActivity?: (turnId: string, signal: AbortSignal) => Promise<SlimTeamActivityDetails>;
  setMode?: (mode: "mentions" | "team") => Promise<void>;
  prepareTeam?: () => Promise<void>;
  stopTeam?: () => Promise<void>;
  agents: ChatCoordinationAgent[];
  availableAgents: DynamicAgentConfig[];
  canManage: boolean;
  available: boolean;
  loading: boolean;
  error: string | null;
  selectedAgentId: string;
  primaryAgentId: string;
  selectAgent: (id: string) => void;
  refresh: () => Promise<void>;
  addAgent: (agentId: string, handle: string) => Promise<void>;
  listDirectoryAgents?: (signal: AbortSignal) => Promise<ChatDirectoryAgent[]>;
}

async function readEnvelope<T>(response: Response): Promise<T> {
  const body = await response.json();
  if (!response.ok || !body.success) throw new Error(body.error || "Could not load chat agents.");
  return body as T;
}

async function readData<T>(response: Response): Promise<T> {
  return (await readEnvelope<{ data: T }>(response)).data;
}

/** Available agents come from the existing Use-filtered domain endpoint. */
export function useChatCoordination(conversationId: string, primaryAgentId: string): ChatCoordination {
  const [enabled, setEnabled] = useState(true);
  const [directoryAvailable, setDirectoryAvailable] = useState(false);
  const [activityAvailable, setActivityAvailable] = useState(false);
  const [slimTeamAvailable, setSlimTeamAvailable] = useState(false);
  const [runtimes, setRuntimes] = useState<Record<string, SlimTeamRuntime>>({});
  const [sandboxAvailable, setSandboxAvailable] = useState(false);
  const [teamAvailable, setTeamAvailable] = useState(true);
  const [mode, setModeState] = useState<"mentions" | "team">("mentions");
  const [handoffs, setHandoffs] = useState<ChatHandoff[]>([]);
  const [teamActivity, setTeamActivity] = useState<{ conversationId: string; turns: SlimTeamActivitySummary[] }>();
  const [agents, setAgents] = useState<ChatCoordinationAgent[]>([]);
  const [availableAgents, setAvailableAgents] = useState<DynamicAgentConfig[]>([]);
  const [canManage, setCanManage] = useState(false);
  const [available, setAvailable] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selection, setSelection] = useState({ conversationId, agentId: primaryAgentId });
  const selectedAgentId = enabled && selection.conversationId === conversationId ? selection.agentId : primaryAgentId;

  const load = useCallback(async (signal?: AbortSignal, background = false) => {
    if (!background) setLoading(true);
    setError(null);
    try {
      const [membershipResponse, catalogResponse] = await Promise.all([
        fetch(`/api/chat/conversations/${encodeURIComponent(conversationId)}/agents`, { signal, cache: "no-store" }),
        fetch("/api/dynamic-agents/available", { signal, cache: "no-store" }),
      ]);
      const membership = await readData<{ enabled?: boolean; team_available?: boolean; activity_available?: boolean; slim_team_available?: boolean; sandbox_available?: boolean; runtimes?: Record<string, SlimTeamRuntime>; directory_available?: boolean; remote_agents?: DynamicAgentConfig[]; agents: ChatCoordinationAgent[]; can_manage: boolean; available: boolean; mode?: "mentions" | "team"; handoffs?: ChatHandoff[]; slim_activity?: SlimTeamActivitySummary[] }>(membershipResponse);
      const catalog = await readData<DynamicAgentConfig[]>(catalogResponse);
      if (signal?.aborted) return;
      setEnabled(membership.enabled !== false);
      setTeamAvailable(membership.team_available !== false);
      setActivityAvailable(membership.activity_available === true);
      setSlimTeamAvailable(membership.slim_team_available === true);
      setRuntimes(membership.runtimes ?? {});
      setSandboxAvailable(membership.sandbox_available === true);
      setDirectoryAvailable(membership.directory_available === true);
      if (membership.enabled === false) setSelection({ conversationId, agentId: primaryAgentId });
      setAgents(membership.agents);
      setModeState(membership.mode ?? "mentions");
      setHandoffs(membership.handoffs ?? []);
      setTeamActivity({ conversationId, turns: membership.slim_activity ?? [] });
      setCanManage(membership.can_manage);
      setAvailable(membership.available);
      setAvailableAgents([...catalog.filter(agent => agent.enabled && !agent.presentation?.app), ...(membership.remote_agents ?? [])]);
    } catch (error) {
      if (!signal?.aborted) setError(error instanceof Error ? error.message : "Could not load chat agents.");
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [conversationId, primaryAgentId]);

  useEffect(() => {
    const controller = new AbortController();
    setAgents([]);
    setActivityAvailable(false);
    setDirectoryAvailable(false);
    setHandoffs([]);
    setModeState("mentions");
    setCanManage(false);
    setAvailableAgents([]);
    void load(controller.signal);
    const onFocus = () => { void load(controller.signal, true); };
    const timer = setInterval(onFocus, 10_000);
    window.addEventListener("focus", onFocus);
    return () => { controller.abort(); clearInterval(timer); window.removeEventListener("focus", onFocus); };
  }, [load]);

  const refresh = useCallback(() => load(), [load]);
  const selectAgent = useCallback((id: string) => setSelection({ conversationId, agentId: id || primaryAgentId }), [conversationId, primaryAgentId]);
  const addAgent = useCallback(async (agentId: string, handle: string) => {
    await readData(await fetch(`/api/chat/conversations/${encodeURIComponent(conversationId)}/agents`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ agent_id: agentId, handle }),
    }));
    await load();
    setSelection({ conversationId, agentId: primaryAgentId });
  }, [conversationId, load, primaryAgentId]);

  const listDirectoryAgents = useCallback(async (signal: AbortSignal) => {
    const response = await fetch(`/api/chat/conversations/${encodeURIComponent(conversationId)}/agents?directory=skills`,
      { signal, cache: "no-store" });
    return (await readData<{ agents: ChatDirectoryAgent[] }>(response)).agents;
  }, [conversationId]);

  const loadSlimActivity = useCallback(async (turnId: string, signal: AbortSignal) => {
    const params = new URLSearchParams({ slim_activity: turnId });
    const { data: contributions, events, replies, unavailable } = await readEnvelope<{
      data: SlimTeamActivityDetails["contributions"]; events?: SlimTeamActivityDetails["events"];
      replies?: SlimTeamActivityDetails["replies"]; unavailable?: SlimTeamActivityDetails["unavailable"];
    }>(await fetch(
      `/api/chat/conversations/${encodeURIComponent(conversationId)}/agents?${params}`, { signal, cache: "no-store" }
    ));
    return { contributions, events, replies, unavailable };
  }, [conversationId]);

  const setMode = useCallback(async (next: "mentions" | "team") => {
    try {
      await readData(await fetch(`/api/chat/conversations/${encodeURIComponent(conversationId)}/agents`, {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: next }),
      }));
      await load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not update coordination mode."); }
  }, [conversationId, load]);

  const prepareTeam = useCallback(async () => {
    if (!canManage || !teamAvailable) return;
    await readData(await fetch(`/api/chat/conversations/${encodeURIComponent(conversationId)}/agents`, {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "automatic" }),
    }));
    setModeState("team");
  }, [canManage, teamAvailable, conversationId]);
  const stopTeam = useCallback(async () => {
    await readData(await fetch(`/api/chat/conversations/${encodeURIComponent(conversationId)}/agents`, {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "stop" }),
    }));
    await load(undefined, true);
  }, [conversationId, load]);

  const hasActiveHandoff = handoffs.some(job => job.runId && ["pending", "processing"].includes(job.status));
  useEffect(() => {
    if (mode !== "team" && !hasActiveHandoff) return;
    const controller = new AbortController();
    let pending = false;
    const timer = setInterval(() => {
      if (pending) return;
      pending = true;
      void fetch(`/api/chat/conversations/${encodeURIComponent(conversationId)}/agents`, { cache: "no-store", signal: controller.signal })
        .then(readData<{ handoffs: ChatHandoff[]; mode: "mentions" | "team"; slim_activity?: SlimTeamActivitySummary[] }>)
        .then(async data => {
          if (controller.signal.aborted) return;
          setHandoffs(data.handoffs); setModeState(data.mode);
          setTeamActivity({ conversationId, turns: data.slim_activity ?? [] });
          // Retry automatic sync even when the membership signature is stable:
          // the store may defer a load while a final browser save is pending.
          if (data.handoffs.length) await useChatStore.getState().loadMessagesFromServer(conversationId);
        }).catch(() => {
          if (!controller.signal.aborted) setError("Could not refresh agent handoffs. Retrying shortly.");
        }).finally(() => { pending = false; });
    }, 3000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [mode, conversationId, hasActiveHandoff]);

  return { activityAvailable, enabled, teamAvailable, slimTeamAvailable, runtimes, sandboxAvailable, mode, handoffs, setMode, agents, availableAgents, canManage, available, loading, error,
    primaryAgentId, selectedAgentId, selectAgent, refresh, addAgent, prepareTeam, stopTeam, loadSlimActivity,
    slimActivity: teamActivity?.conversationId === conversationId ? teamActivity.turns : undefined,
    listDirectoryAgents: directoryAvailable ? listDirectoryAgents : undefined };
}
