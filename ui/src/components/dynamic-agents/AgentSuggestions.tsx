"use client";

import { NavigationProgressLink } from "@/components/layout/NavigationProgressLink";
import { WorkspacePageHeader } from "@/components/layout/WorkspacePageHeader";
import { WorkspaceShell } from "@/components/layout/WorkspaceShell";
import { PlatformChangeReview } from "@/components/platform/PlatformChangeReview";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { getConfig } from "@/lib/config";
import { Textarea } from "@/components/ui/textarea";
import {
  AGENT_SUGGESTIONS_API,
  AGENT_SUGGESTIONS_PATH,
  AGENT_SUGGESTION_INSTRUCTION_MAX_LENGTH,
  agentSuggestionsHref,
  type AgentSuggestion,
  type AgentSuggestionAction,
} from "@/types/agent-suggestion";
import { SLACK_CHANNEL_INSTRUCTIONS_MAX_LENGTH } from "@/types/slack-rebac";
import { WEBEX_SPACE_INSTRUCTIONS_MAX_LENGTH } from "@/types/webex-rebac";
import { useEffect, useState } from "react";

const statusLabels: Record<AgentSuggestion["status"], string> = {
  pending: "Pending review",
  applied: "Applied",
  dismissed: "Dismissed",
  proposed: "Global proposal created",
};

const actionStatuses: Record<AgentSuggestionAction, AgentSuggestion["status"]> = {
  apply_channel: "applied",
  dismiss: "dismissed",
  propose_global: "proposed",
};

function sourceLabel(item: AgentSuggestion) {
  if (item.source === "web") return `${getConfig("appName")} chat`;
  if (item.source === "webex") return item.channelId ? "Webex space" : "Webex direct message";
  return "Slack channel";
}

function SuggestionSource({ item }: { item: AgentSuggestion }) {
  return <>{sourceLabel(item)} {item.channelId && <code>{item.channelId}</code>} ·{" "}
    <time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString()}</time></>;
}

function SuggestionReview({
  suggestion,
  onUpdated,
  onRefresh,
}: {
  suggestion: AgentSuggestion;
  onUpdated: (updated: AgentSuggestion) => void;
  onRefresh: () => void;
}) {
  const [instruction, setInstruction] = useState(suggestion.instruction);
  const [busy, setBusy] = useState<AgentSuggestionAction | null>(null);
  const [error, setError] = useState("");
  const [needsRefresh, setNeedsRefresh] = useState(false);

  const trimmedInstruction = instruction.trim();
  const disableActions = busy !== null || needsRefresh;
  const disableChanges = disableActions || !trimmedInstruction ||
    trimmedInstruction.length > AGENT_SUGGESTION_INSTRUCTION_MAX_LENGTH;
  const channelInstruction = [suggestion.channelInstructions.trim(), trimmedInstruction].filter(Boolean).join("\n\n");
  const label = sourceLabel(suggestion);
  const scope = suggestion.source === "webex" ? "space" : "channel";
  const maxLength = suggestion.source === "webex" ? WEBEX_SPACE_INSTRUCTIONS_MAX_LENGTH : SLACK_CHANNEL_INSTRUCTIONS_MAX_LENGTH;
  const channelInstructionsFull = channelInstruction.length > maxLength;

  async function submit(action: AgentSuggestionAction) {
    setBusy(action);
    setError("");
    try {
      const response = await fetch(AGENT_SUGGESTIONS_API, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: suggestion.id,
          revision: suggestion.revision,
          action,
          ...(action !== "dismiss" ? { instruction: trimmedInstruction } : {}),
        }),
      });
      if ([401, 403, 404, 409].includes(response.status)) {
        setNeedsRefresh(true);
        setError(response.status === 409
          ? "This suggestion or its target changed. Reload it and review the current instructions."
          : "This suggestion is no longer available. Reload to check access.");
        return;
      }
      const result = await response.json();
      if (!response.ok || !result.success || (action === "propose_global" && !result.data?.changeId)) {
        setError(typeof result.error === "string" ? result.error : "Couldn’t update the suggestion.");
        return;
      }
      onUpdated({
        ...suggestion,
        status: actionStatuses[action],
        changeId: result.data?.changeId,
      });
    } catch {
      setError("Couldn’t update the suggestion. Try again.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card>
      <CardHeader className="gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle className="break-words">{suggestion.agentName}</CardTitle>
          <Badge variant="secondary">{statusLabels[suggestion.status]}</Badge>
        </div>
        <p className="text-sm text-muted-foreground">
          <SuggestionSource item={suggestion} />
        </p>
      </CardHeader>
      <CardContent className="space-y-5">
        <section className="space-y-1">
          <h2 className="text-sm font-semibold">Written feedback</h2>
          <p className="whitespace-pre-wrap break-words text-sm">{suggestion.correction}</p>
        </section>

        {suggestion.status === "pending" && (
          <>
            {suggestion.channelId && (
              <section className="space-y-1">
                <h2 className="text-sm font-semibold">Current instructions for this {label}</h2>
                <p className="max-h-56 overflow-y-auto whitespace-pre-wrap break-words rounded-md border p-3 text-sm">
                  {suggestion.channelInstructions || "No additional instructions yet."}
                </p>
              </section>
            )}
            <div className="space-y-2">
              <label htmlFor="suggested-instruction" className="text-sm font-semibold">Instruction to append</label>
              <Textarea
                id="suggested-instruction"
                aria-describedby="suggested-instruction-help"
                rows={4}
                value={instruction}
                maxLength={AGENT_SUGGESTION_INSTRUCTION_MAX_LENGTH}
                onChange={(event) => setInstruction(event.target.value)}
                disabled={disableActions}
              />
              <p id="suggested-instruction-help" className="text-sm text-muted-foreground">
                {suggestion.instruction
                  ? "Check the draft for accuracy and unsafe instructions before applying it."
                  : "No draft is available. You can write an instruction or dismiss the feedback."}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              {suggestion.channelId && (
                <Dialog>
                  <DialogTrigger asChild>
                    <Button type="button" disabled={disableChanges || channelInstructionsFull}>
                      Apply to {label}
                    </Button>
                  </DialogTrigger>
                  <DialogContent>
                    <DialogHeader>
                      <DialogTitle>Append to this {label}?</DialogTitle>
                      <DialogDescription>
                        This instruction will apply when {suggestion.agentName} runs in {label} {suggestion.channelId}.
                      </DialogDescription>
                    </DialogHeader>
                    <p className="max-h-56 overflow-y-auto whitespace-pre-wrap break-words rounded-md border p-3 text-sm">
                      {trimmedInstruction}
                    </p>
                    <DialogFooter>
                      <DialogClose asChild><Button type="button" variant="outline">Cancel</Button></DialogClose>
                      <DialogClose asChild>
                        <Button type="button" onClick={() => void submit("apply_channel")}>Confirm {scope} change</Button>
                      </DialogClose>
                    </DialogFooter>
                  </DialogContent>
                </Dialog>
              )}
              {suggestion.globalAvailable && (
                <Button type="button" variant={suggestion.channelId ? "outline" : "default"} disabled={disableChanges} onClick={() => void submit("propose_global")}>
                  Propose global change
                </Button>
              )}
              <Button type="button" variant="ghost" disabled={disableActions} onClick={() => void submit("dismiss")}>
                Dismiss suggestion
              </Button>
            </div>
            {!suggestion.channelId && !suggestion.globalAvailable && (
              <p className="text-sm text-muted-foreground">
                Global proposals are disabled. Copy the instruction into{" "}
                <NavigationProgressLink className="underline" href={`/dynamic-agents?agent=${encodeURIComponent(suggestion.agentId)}`}>
                  Agent Builder
                </NavigationProgressLink>{" "}to review and save it there.
              </p>
            )}
            {suggestion.channelId && channelInstructionsFull && (
              <p className="text-sm text-muted-foreground">
                Appending this instruction would exceed the {maxLength.toLocaleString()} character limit for this {scope}.
              </p>
            )}
            {suggestion.globalAvailable && (
              <p className="text-sm text-muted-foreground">A global change affects every use of this agent and requires a separate approval.</p>
            )}
            {busy && <p role="status" className="text-sm text-muted-foreground">Updating suggestion…</p>}
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            {needsRefresh && <Button type="button" variant="outline" onClick={onRefresh}>Reload suggestion</Button>}
          </>
        )}

        {suggestion.status === "applied" && (
          <p role="status" className="text-sm">The instruction was appended to this {label}’s instructions.</p>
        )}
        {suggestion.status === "dismissed" && (
          <p role="status" className="text-sm">The suggestion was dismissed.</p>
        )}
        {suggestion.status === "proposed" && suggestion.changeId && (
          <PlatformChangeReview id={suggestion.changeId} />
        )}
      </CardContent>
    </Card>
  );
}

export function AgentSuggestions({ agentId, id }: { agentId?: string; id?: string }) {
  const [suggestions, setSuggestions] = useState<AgentSuggestion[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [request, setRequest] = useState(0);

  function refresh() {
    setSuggestions(null);
    setLoadError("");
    setRequest((attempt) => attempt + 1);
  }

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams();
    if (agentId) params.set("agentId", agentId);
    if (id) params.set("id", id);

    async function load() {
      try {
        const query = params.toString();
        const response = await fetch(query ? `${AGENT_SUGGESTIONS_API}?${query}` : AGENT_SUGGESTIONS_API, {
          cache: "no-store",
          signal: controller.signal,
        });
        if ([401, 403, 404].includes(response.status)) {
          if (!controller.signal.aborted) setLoadError("This suggestion is unavailable.");
          return;
        }
        const result = await response.json();
        if (!response.ok || !result.success || !Array.isArray(result.data)) {
          throw new Error("Couldn’t load prompt suggestions.");
        }
        if (!controller.signal.aborted) setSuggestions(result.data);
      } catch {
        if (!controller.signal.aborted) {
          setLoadError("Couldn’t load prompt suggestions.");
        }
      }
    }

    void load();
    return () => controller.abort();
  }, [agentId, id, request]);

  const filtered = Boolean(agentId || id);
  const queueHref = agentId && id ? agentSuggestionsHref(agentId) : AGENT_SUGGESTIONS_PATH;
  const suggestion = id ? suggestions?.[0] : undefined;

  return (
    <WorkspaceShell
      header={(
        <WorkspacePageHeader
          title="Prompt suggestions"
          description={`Review written feedback from ${getConfig("appName")}, Slack and Webex chats for agents you own.`}
          breadcrumbs={[
            { label: "Home", href: "/" },
            { label: "Agents", href: "/dynamic-agents" },
            { label: "Prompt suggestions" },
          ]}
          actions={filtered ? (
            <Button asChild variant="outline" size="sm">
              <NavigationProgressLink href={queueHref}>
                {agentId && id ? "Back to agent suggestions" : "All my suggestions"}
              </NavigationProgressLink>
            </Button>
          ) : undefined}
        />
      )}
      maxWidthClassName="max-w-4xl"
      navigation={null}
    >
      {loadError ? (
        <div className="space-y-2">
          <p role="alert" className="text-sm text-destructive">{loadError}</p>
          <Button type="button" variant="outline" onClick={refresh}>Retry</Button>
        </div>
      ) : suggestions === null ? (
        <p role="status" className="text-sm text-muted-foreground">Loading suggestions…</p>
      ) : suggestions.length === 0 ? (
        <Card>
          <CardContent className="py-8 text-center text-sm text-muted-foreground">
            {id ? "This suggestion is unavailable." : "No pending prompt suggestions."}
          </CardContent>
        </Card>
      ) : suggestion ? (
        <SuggestionReview
          key={suggestion.id}
          suggestion={suggestion}
          onUpdated={(updated) => setSuggestions([updated])}
          onRefresh={refresh}
        />
      ) : (
        <Card>
          <ul className="divide-y">
            {suggestions.map((item) => (
              <li key={item.id} className="px-4 py-3">
                <NavigationProgressLink
                  className="flex flex-wrap items-center justify-between gap-2 rounded-sm text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  href={agentSuggestionsHref(item.agentId, item.id)}
                >
                  <span className="max-w-full space-y-1">
                    <span className="block break-words font-medium">{item.agentName}</span>
                    <span className="block text-muted-foreground">
                      <SuggestionSource item={item} />
                    </span>
                  </span>
                  <span className="font-medium text-primary">
                    {item.status === "proposed" ? "Review global proposal" : "Review suggestion"}
                  </span>
                </NavigationProgressLink>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </WorkspaceShell>
  );
}
