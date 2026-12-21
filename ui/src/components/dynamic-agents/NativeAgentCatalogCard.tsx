"use client";

import { getConfig } from "@/lib/config";
import { useRef, useState, type ReactNode } from "react";
import { Info } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { LastReviewBadge } from "@/components/ai-review";
import { getAgentPresentation } from "@/lib/agent-presentation";
import type { AgentCatalogRelationship, DynamicAgentConfigWithPermissions } from "@/types/dynamic-agent";
import { AgentCatalogCard } from "./AgentCatalogCard";
import { AgentIdentity } from "./AgentIdentity";
import { AgentProtocolBadge } from "./AgentTechnology";

const ACCESS_LABELS: Record<AgentCatalogRelationship, string> = {
  owner: "Owned by you",
  team_owner: "Owned by your team",
  team_shared: "Shared with your team",
  global: "Global",
  available: "Available to you",
};

export function NativeAgentCatalogCard({ agent, actions, status, onOpen, onChat, chatDisabled, error, onDismiss }: {
  agent: DynamicAgentConfigWithPermissions; actions: ReactNode; status: ReactNode; onOpen: () => void;
  onChat: () => void; chatDisabled: boolean; error?: string; onDismiss: () => void;
}) {
  const [details, setDetails] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const identity = (decorative = false) => <AgentIdentity agent={agent} harnessId={agent.execution_harness_id} presentation={agent.presentation} decorative={decorative} />;
  const runtime = getAgentPresentation(agent.execution_harness_id, agent.presentation).label.replace(/^Execution harness: /, "");
  const access = ACCESS_LABELS[agent.catalog_relationship ?? (agent.visibility === "global" ? "global" : "available")];
  const source = agent.config_driven ? "Deployment configuration" : agent.catalog_created_by_you ? "Created by you" : `Created in ${getConfig("appName")}`;
  const canEdit = !agent.config_driven && agent.permissions?.can_write === true;
  const subagents = (agent.subagents?.length || 0) + (agent.allowed_remote_agents?.length || 0);
  const actionError = error && <div role="alert" className="text-xs text-destructive">{error}<Button type="button" variant="ghost" size="sm" onClick={onDismiss}>Dismiss</Button></div>;
  return <>
    <AgentCatalogCard name={agent.name} agent={agent} identity={identity()} subtitle={`${access} · ${source}`} onActivate={onOpen} footer={<><div className="flex items-center gap-1"><Button type="button" variant="outline" size="sm" className="h-8 px-2.5 text-xs" onClick={onOpen} aria-label={`${canEdit ? "Edit" : "View"} ${agent.name}`}>{canEdit ? "Edit agent" : "View agent"}</Button><Button ref={trigger} type="button" variant="ghost" size="sm" className="h-8 w-8 p-0" onClick={() => setDetails(true)} aria-label={`Details for ${agent.name}`} title="View details"><Info className="h-4 w-4" /></Button></div><Button type="button" size="sm" className="h-8 px-2.5 text-xs" onClick={onChat} disabled={chatDisabled} aria-label={`Chat with ${agent.name}`}>Chat</Button></>}>
      <p className="line-clamp-2 text-xs text-muted-foreground">{agent.description || "No description provided."}</p>
      <div className="flex min-w-0 items-center gap-2"><p className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={runtime}>{runtime}</p>{["claude_code_acp", "claude_code_cli_acp"].includes(agent.execution_harness_id || "") && <AgentProtocolBadge protocol="acp" />}</div>
      <div className="flex flex-wrap items-center gap-1.5"><Badge variant="outline">{Object.keys(agent.allowed_tools || {}).length} MCP server{Object.keys(agent.allowed_tools || {}).length === 1 ? "" : "s"}</Badge>{subagents > 0 && <Badge variant="outline">{subagents} specialists</Badge>}{agent.skills?.length > 0 && <Badge variant="outline">{agent.skills.length} skills</Badge>}<LastReviewBadge review={agent.last_review} />{status}</div>
      {agent.execution_readiness?.ready === false && <p className="text-xs text-amber-600 dark:text-amber-400">Needs attention: {agent.execution_readiness.message}</p>}
      {actionError}
    </AgentCatalogCard>
    <Dialog open={details} onOpenChange={setDetails}><DialogContent onCloseAutoFocus={event => { event.preventDefault(); trigger.current?.focus(); }} className="max-h-[calc(100dvh-2rem)] w-[min(42rem,calc(100%-2rem))] min-w-0 max-w-2xl overflow-y-auto p-4 [overflow-wrap:anywhere] sm:p-6"><DialogHeader><DialogTitle className="flex min-w-0 items-center gap-3 pr-6 text-left leading-snug">{identity(true)}{agent.name}</DialogTitle><DialogDescription>{agent.description || "Agent details and management actions."}</DialogDescription></DialogHeader>
      <dl className="grid min-w-0 grid-cols-1 gap-4 text-sm sm:grid-cols-2"><div><dt className="text-xs text-muted-foreground">Runtime</dt><dd>{runtime}</dd></div><div><dt className="text-xs text-muted-foreground">Visibility</dt><dd>{agent.visibility}</dd></div><div><dt className="text-xs text-muted-foreground">Your access</dt><dd>{access}</dd></div><div><dt className="text-xs text-muted-foreground">Source</dt><dd>{source}</dd></div><div><dt className="text-xs text-muted-foreground">Status</dt><dd>{status}</dd></div></dl>
      {agent.execution_readiness?.ready === false && <p className="text-sm text-amber-600 dark:text-amber-400">Needs attention: {agent.execution_readiness.message}</p>}
      {actionError}
      <div className="flex flex-wrap items-center justify-between gap-3"><Button type="button" variant="outline" onClick={onOpen}>Open agent</Button>{actions}</div>
    </DialogContent></Dialog>
  </>;
}
