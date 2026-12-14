"use client";

import { useEffect, useState } from "react";
import { Plus, Loader2 } from "lucide-react";
import { Select } from "@/components/ui/select";
import { AgentPicker } from "@/components/ui/agent-picker";
import { SearchablePicker } from "@/components/ui/searchable-picker";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { AGENT_HANDLE_PATTERN, MAX_COORDINATION_AGENTS, RESERVED_HANDLES, SLIM_TEAM_RUNTIME_LABELS, suggestedAgentHandle, type ChatDirectoryAgent } from "@/lib/chat-coordination";
import type { ChatCoordination } from "@/hooks/use-chat-coordination";

function skillLabel(path: string): string {
  const name = path.split("/").at(-1) || path;
  return name.replace(/[_-]+/g, " ").replace(/^./, first => first.toUpperCase());
}

export function AddChatAgentDialog({ coordination, disabled }: { coordination: ChatCoordination; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState("registered");
  const [agentId, setAgentId] = useState("");
  const [handle, setHandle] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [skill, setSkill] = useState("");
  const [directoryAgents, setDirectoryAgents] = useState<ChatDirectoryAgent[] | null>(null);
  const [directoryError, setDirectoryError] = useState<string | null>(null);
  const [directoryAttempts, setDirectoryAttempts] = useState(0);
  const { listDirectoryAgents } = coordination;
  const directory = source === "directory";
  const skills = [...new Set(directoryAgents?.flatMap(agent => agent.skills))].sort((a, b) =>
    skillLabel(a).localeCompare(skillLabel(b)) || a.localeCompare(b));
  const matches = listDirectoryAgents ? directoryAgents?.filter(agent => agent.skills.includes(skill)) ?? [] : [];
  const choices = (directory ? matches :
    coordination.availableAgents
      .filter(agent => (agent.execution_harness_id === "a2a_remote") === (source === "a2a"))
      .map(agent => ({ id: agent._id, name: agent.name, runtime: coordination.runtimes?.[agent._id] })))
    .filter(agent => agent.id !== coordination.primaryAgentId &&
      !coordination.agents.some(member => member.agent_id === agent.id));
  const selected = choices.find(agent => agent.id === agentId);
  const sandbox = selected?.runtime && selected.runtime !== "actor" ? SLIM_TEAM_RUNTIME_LABELS[selected.runtime] : undefined;

  useEffect(() => {
    if (!open || !directory || !listDirectoryAgents) return;
    const controller = new AbortController();
    void listDirectoryAgents(controller.signal).then(agents => {
      if (!controller.signal.aborted) setDirectoryAgents(agents);
    }).catch(cause => {
      if (!controller.signal.aborted) {
        setDirectoryError(cause instanceof Error ? cause.message : "Could not load skills from Agent Directory.");
      }
    });
    return () => controller.abort();
  }, [open, directory, listDirectoryAgents, directoryAttempts]);

  const resetChoice = () => {
    setAgentId("");
    setHandle("");
    setError(null);
  };
  const resetDirectory = () => {
    setSkill("");
    setDirectoryAgents(null);
    setDirectoryError(null);
    resetChoice();
  };
  const changeOpen = (value: boolean) => {
    if (saving) return;
    setOpen(value);
    if (!value) resetDirectory();
  };

  const duplicateHandle = RESERVED_HANDLES.has(handle) || coordination.agents.some(agent => agent.handle === handle);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!selected || duplicateHandle || !AGENT_HANDLE_PATTERN.test(handle)) return;
    setSaving(true);
    setError(null);
    try {
      await coordination.addAgent(agentId, handle);
      setOpen(false);
      resetDirectory();
    } catch (error) { setError(error instanceof Error ? error.message : "Could not add this agent."); }
    finally { setSaving(false); }
  };
  return <Dialog open={open} onOpenChange={changeOpen}>
    <DialogTrigger asChild><Button size="sm" variant="outline" className="w-full" disabled={disabled || !coordination.canManage || !coordination.available || coordination.agents.length >= MAX_COORDINATION_AGENTS}>
      <Plus className="mr-2 h-3.5 w-3.5" aria-hidden="true" />Add agent
    </Button></DialogTrigger>
    <DialogContent className="sm:max-w-md">
      <DialogHeader><DialogTitle>Add an agent to this chat</DialogTitle><DialogDescription>Choose an agent you can use. Primary can assign it work using your current access, or you can address it directly with @mentions.</DialogDescription></DialogHeader>
      <div className="space-y-2">
        <Label htmlFor="chat-agent-source">Agent source</Label>
        <Select id="chat-agent-source" value={source} disabled={saving} onChange={event => {
          setSource(event.target.value);
          resetDirectory();
        }}>
          <option value="registered">CAIPE agent</option>
          <option value="a2a">Remote A2A agent — Experimental</option>
          {listDirectoryAgents && <option value="directory">Find by skill</option>}
        </Select>
      </div>
      {directory && <div className="space-y-2">
        <Label htmlFor="chat-agent-skill">Skill</Label>
        <SearchablePicker
          id="chat-agent-skill"
          ariaLabel="Skill"
          options={skills}
          selected={skill || undefined}
          onSelect={value => { setSkill(value); resetChoice(); }}
          getOptionKey={path => path}
          getOptionLabel={skillLabel}
          getSearchText={path => [path, path.replace(/[\/_-]+/g, " ")]}
          renderOption={path => <span className="min-w-0">
            <span className="block">{skillLabel(path)}</span>
            <span className="block break-all text-xs text-muted-foreground">{path}</span>
          </span>}
          placeholder="Browse or search skills"
          searchPlaceholder="Search skills by keyword"
          emptyLabel={skills.length ? "No skills match this keyword." : "No approved skills are available."}
          loading={!directoryAgents && !directoryError}
          loadingLabel="Loading approved skills…"
          error={directoryError}
          onRetry={() => { setDirectoryError(null); setDirectoryAttempts(attempt => attempt + 1); }}
          required
          disabled={saving || !listDirectoryAgents}
        />
        <p role="status" className="text-xs text-muted-foreground">
          {skill && (choices.length === 0 ? "Matching teammates are already in this chat." :
            `${choices.length} approved ${choices.length === 1 ? "teammate" : "teammates"} found.`)}
        </p>
      </div>}
      <form onSubmit={submit} className="space-y-4">
        <div className="space-y-2"><Label htmlFor="chat-coordination-agent">Agent</Label><AgentPicker id="chat-coordination-agent" ariaLabel="Coordination agent" value={agentId}
          onChange={id => { setAgentId(id); setHandle(suggestedAgentHandle(choices.find(agent => agent.id === id)?.name ?? id)); }}
          options={choices.map(agent => ({ value: agent.id, label: agent.name }))} loading={!directory && coordination.loading}
          error={directory ? null : coordination.error} onRetry={directory ? undefined : () => void coordination.refresh()}
          placeholder={directory && !skill ? "Choose a skill first" : "Choose an agent"} required
          disabled={saving || (directory && choices.length === 0)} />
        </div>
        <div className="space-y-2"><Label htmlFor="coordination-handle">Chat handle</Label><Input id="coordination-handle" value={handle} onChange={event => setHandle(event.target.value.toLowerCase())} maxLength={32} placeholder="reviewer" disabled={saving} aria-describedby="coordination-handle-help" />
          <p id="coordination-handle-help" className="text-xs text-muted-foreground">Use @{handle || "reviewer"} at the start of a message. 2–32 letters, numbers or hyphens.</p>
          {duplicateHandle && <p role="alert" className="text-xs text-destructive">This handle is already in use.</p>}
        </div>
        {sandbox && <p className="text-xs text-muted-foreground">Runs in a {sandbox} with no tools. It answers only this chat’s @team turns, and its notes reach other teammates through Primary.</p>}
        {(source === "a2a" || directory) && !sandbox && <p className="text-xs text-muted-foreground">Uses the approved A2A registry and your connected credentials. The remote service runs its own tools and receives assignments; it cannot initiate chat handoffs without a compatible bridge.</p>}
        <div className="rounded-md bg-muted/50 p-3 text-xs text-muted-foreground space-y-2"><p>This agent receives messages addressed to it and its own session history. Earlier chat messages and other agents’ workspaces are not copied.</p><p>Each participant needs their own agent and tool access. Connected credentials are not shared.</p></div>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <div className="flex justify-end gap-2"><Button type="button" variant="ghost" disabled={saving} onClick={() => changeOpen(false)}>Cancel</Button><Button type="submit" disabled={saving || !selected || !AGENT_HANDLE_PATTERN.test(handle) || duplicateHandle}>{saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Join chat</Button></div>
      </form>
    </DialogContent>
  </Dialog>;
}
