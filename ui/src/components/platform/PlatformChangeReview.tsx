"use client";

import { Check, FileDiff, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { diffLines } from "@/components/ai-assist/diff-lines";
import { LineDiff } from "@/components/ai-assist/LineDiff";
import { Button } from "@/components/ui/button";
import type { PlatformProposal } from "@/lib/platform-changes.server";

type Proposal = Pick<PlatformProposal, "change_id" | "kind" | "operation" | "resource_id" |
  "clone_from_agent_id" | "reason" | "status" | "diff" | "result">;

const kindLabels: Record<string, string> = {
  autonomous: "autonomous task",
  rag_collection: "knowledge base collection",
  rag_web_source: "web source",
};

const statusLabels: Record<Proposal["status"], string> = {
  pending: "Awaiting review",
  applying: "Applying",
  applied: "Applied",
  cancelled: "Discarded",
  expired: "Expired",
  uncertain: "Application status uncertain",
};

const MAX_VISUAL_DIFF_LINES = 500;

function fieldText(value: unknown) {
  return typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? "—";
}

function FieldValue({ value }: { value: unknown }) {
  return <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs">{fieldText(value)}</pre>;
}

function PromptDiff({ label, before, after }: { label: string; before: unknown; after: unknown }) {
  const previous = before == null ? "" : before;
  const next = after == null ? "" : after;
  if (typeof previous === "string" && typeof next === "string" &&
      previous.split("\n").length <= MAX_VISUAL_DIFF_LINES && next.split("\n").length <= MAX_VISUAL_DIFF_LINES) {
    const lines = diffLines(previous, next);
    if (lines.some(line => line.op !== "equal")) {
      return <LineDiff role="region" aria-label={label} tabIndex={0} className="rounded-md bg-background py-2" lines={lines} />;
    }
  }
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div><p className="mb-1 text-xs font-medium">Before</p><FieldValue value={before} /></div>
      <div><p className="mb-1 text-xs font-medium">After</p><FieldValue value={after} /></div>
    </div>
  );
}

function ChangeDetails({ diff }: { diff: Proposal["diff"] }) {
  const fields = Object.entries(diff);
  const isPrompt = ([name]: [string, unknown]) => name === "system_prompt" || name === "prompt";
  const values = fields.filter(field => !isPrompt(field));
  const prompts = fields.filter(isPrompt);
  return (
    <div className="space-y-3">
      {values.length > 0 && (
        <table className="w-full table-fixed text-left text-xs">
          <caption className="sr-only">Proposed field changes</caption>
          <thead className="bg-muted/50">
            <tr>
              <th scope="col" className="w-1/4 rounded-l-md p-2">Field</th>
              <th scope="col" className="p-2">Before</th>
              <th scope="col" className="rounded-r-md p-2">After</th>
            </tr>
          </thead>
          <tbody>
            {values.map(([field, { before, after }]) => (
              <tr key={field} className="border-b align-top">
                <th scope="row" className="break-words p-2 font-medium">{field.replaceAll("_", " ")}</th>
                <td className="p-2"><FieldValue value={before} /></td>
                <td className="p-2"><FieldValue value={after} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {prompts.map(([field, { before, after }]) => {
        const label = field === "system_prompt" ? "System prompt changes" : "Prompt changes";
        return (
          <div key={field} className="space-y-1">
            <p className="text-xs font-medium">{label}</p>
            <PromptDiff label={label} before={before} after={after} />
          </div>
        );
      })}
    </div>
  );
}

export function PlatformChangeReview({ id, actionsDisabled = false, onContinue }: {
  id: string;
  actionsDisabled?: boolean;
  onContinue?: () => Promise<void>;
}) {
  const headingId = useId();
  const detailsToggle = useRef<HTMLButtonElement>(null);
  const [proposal, setProposal] = useState<Proposal>();
  const [error, setError] = useState<string>();
  const [unavailable, setUnavailable] = useState(false);
  const [continueError, setContinueError] = useState(false);
  const [busy, setBusy] = useState<"apply" | "cancel" | "continue">();
  const [detailsOpen, setDetailsOpen] = useState<boolean>();
  const [refreshCount, setRefreshCount] = useState(0);
  const endpoint = `/api/platform/changes/${id}`;

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(endpoint, { cache: "no-store", signal: controller.signal });
        if (!controller.signal.aborted) setUnavailable([403, 404].includes(response.status));
        if (!response.ok) throw new Error();
        const { data } = await response.json() as { data?: Proposal };
        if (data?.change_id !== id || !data.diff) throw new Error();
        if (!controller.signal.aborted) setProposal(data);
      } catch {
        if (!controller.signal.aborted) setError("This proposal is unavailable.");
      }
    }
    void load();
    return () => controller.abort();
  }, [endpoint, id, refreshCount]);

  function refresh() {
    setProposal(undefined);
    setError(undefined);
    setUnavailable(false);
    setDetailsOpen(undefined);
    setRefreshCount(count => count + 1);
  }

  async function continueConversation() {
    if (actionsDisabled || !onContinue) return;
    setBusy("continue");
    setContinueError(false);
    try {
      await onContinue();
    } catch {
      setContinueError(true);
    } finally {
      setBusy(undefined);
    }
  }

  async function respond(action: "apply" | "cancel") {
    if (actionsDisabled || busy || error || proposal?.change_id !== id || proposal.status !== "pending") return;
    detailsToggle.current?.focus({ preventScroll: true });
    setDetailsOpen(false);
    setBusy(action);
    try {
      const response = await fetch(`${endpoint}/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(action === "apply" ? { confirmed: true } : {}),
      });
      if (response.status === 409) {
        setDetailsOpen(true);
        setError("The proposal or its resource has changed. Check the current status before continuing.");
        return;
      }
      if (!response.ok) throw new Error();
      const { data } = await response.json() as { data?: Proposal };
      if (data?.change_id !== id || data.status !== (action === "apply" ? "applied" : "cancelled")) throw new Error();
      setProposal(action === "cancel" ? { ...proposal, status: data.status } : data);
      await continueConversation();
    } catch {
      setDetailsOpen(true);
      setError("Could not confirm the result. Check the current proposal status.");
    } finally {
      setBusy(undefined);
    }
  }

  const current = proposal?.change_id === id ? proposal : undefined;
  const result = current?.status === "applied" ? current.result : undefined;
  const showDetails = detailsOpen ?? (current?.status === "pending");
  const detailsId = `${headingId}-details`;

  return (
    <section aria-labelledby={headingId} className="mt-3 min-w-0 space-y-3 rounded-xl border bg-card p-3">
      <h3 id={headingId} className="flex items-center gap-2 text-sm font-semibold">
        <FileDiff aria-hidden="true" className="size-4 shrink-0" />
        Review proposed change
      </h3>
      <p role="status" className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        {current?.status === "applied" && <Check aria-hidden="true" className="size-3 shrink-0 text-emerald-600 dark:text-emerald-400" />}
        {current?.status === "cancelled" && <X aria-hidden="true" className="size-3 shrink-0 text-destructive" />}
        {busy === "apply" ? "Applying…" : busy === "cancel" ? "Discarding…" :
          current ? statusLabels[current.status] : !error ? "Loading proposal…" : null}
      </p>
      {error && (
        <div className="space-y-2">
          <p role="alert" className="text-sm text-destructive">{error}</p>
          <Button type="button" variant="outline" size="sm" onClick={refresh}>Check proposal status</Button>
        </div>
      )}
      {continueError && onContinue && (
        <p role="alert" className="text-sm text-destructive">The conversation could not continue. Try again.</p>
      )}
      {!actionsDisabled && onContinue && (unavailable || (current &&
        ["applied", "cancelled", "expired", "uncertain"].includes(current.status))) && (
        <Button type="button" size="sm" variant="outline" disabled={!!busy} onClick={() => void continueConversation()}>Continue conversation</Button>
      )}
      {current && (
        <>
          <p className="break-words text-sm font-medium">
            {current.clone_from_agent_id ? `Copy agent ${current.clone_from_agent_id}`
              : `${current.operation === "create" ? "Create" : "Update"} ${kindLabels[current.kind] ?? current.kind}${current.resource_id ? ` · ${current.resource_id}` : ""}`}
          </p>
          <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">{current.reason}</p>
          <Button ref={detailsToggle} type="button" size="sm" variant="ghost" aria-expanded={showDetails} aria-controls={detailsId}
            onClick={() => setDetailsOpen(!showDetails)}>
            {showDetails ? "Hide changes" : "Show changes"}
          </Button>
          <div id={detailsId} hidden={!showDetails}>
            {showDetails && <ChangeDetails diff={current.diff} />}
          </div>
          {!actionsDisabled && current.status === "pending" && (
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" disabled={!!busy || !!error} onClick={() => void respond("apply")}>Apply change</Button>
              <Button type="button" size="sm" variant="outline" disabled={!!busy || !!error} onClick={() => void respond("cancel")}>Discard proposal</Button>
            </div>
          )}
          {current.status === "applying" && (
            <Button type="button" size="sm" variant="outline" onClick={refresh}>Check proposal status</Button>
          )}
          {result?.resource_id && <p className="break-words text-sm">Resource ID <code>{result.resource_id}</code></p>}
          {result && "ingestion_status" in result && (
            <p className="text-sm">
              {result.ingestion_status === "ingesting"
                ? "Web source saved. Check Knowledge Bases for ingestion progress."
                : "Web source saved. Retry ingestion in Knowledge Bases."}
            </p>
          )}
        </>
      )}
    </section>
  );
}
