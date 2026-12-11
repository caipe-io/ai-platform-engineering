"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { LoaderCircle, MessageSquare, RefreshCw } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export type AssistantHistoryItem = { id: string; title: string; updatedAt?: string; titlePending?: boolean };

export const ASSISTANT_TITLE_REFRESH_DELAYS_MS = [500, 1_000, 2_000, 4_000, 4_000, 4_000, 4_000];

export function AssistantHistory({
  title, listLabel, load, selectedId, onSelect, renderActions, headerActions, revision = 0, disabled = false,
}: {
  title: string;
  listLabel: string;
  load: (page: number, signal?: AbortSignal) => Promise<{ items: AssistantHistoryItem[]; hasMore: boolean }>;
  selectedId?: string;
  onSelect: (id: string) => Promise<void>;
  renderActions?: (item: AssistantHistoryItem, refresh: () => void, disabled: boolean) => ReactNode;
  headerActions?: ReactNode;
  revision?: number;
  disabled?: boolean;
}): React.ReactElement {
  const [items, setItems] = useState<AssistantHistoryItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [pending, setPending] = useState(false);
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const generation = useRef(0);
  const busy = pending || disabled;

  useEffect(() => {
    const request = new AbortController();
    let titleTimer: ReturnType<typeof setTimeout> | undefined;
    let titleAttempt = 0;
    function watchTitles(rows: AssistantHistoryItem[]) {
      const pendingIds = new Set(rows.filter(item => item.titlePending).map(item => item.id));
      const delay = ASSISTANT_TITLE_REFRESH_DELAYS_MS[titleAttempt];
      if (!pendingIds.size || delay === undefined || request.signal.aborted) return;
      titleAttempt += 1;
      titleTimer = setTimeout(() => {
        void load(1, request.signal).then(({ items: fresh }) => {
          if (request.signal.aborted) return;
          const watched = fresh.filter(item => pendingIds.has(item.id));
          const updated = new Map(watched.map(item => [item.id, item]));
          setItems(current => current.map(item => item.titlePending ? updated.get(item.id) ?? item : item));
          watchTitles(watched);
        }).catch(() => {
          // Keep the displayed fallback title when the background refresh fails.
        });
      }, delay);
    }
    generation.current += 1;
    setLoading(true);
    setError(null);
    setItems([]);
    setPending(false);
    void load(1, request.signal).then(result => {
      if (request.signal.aborted) return;
      setItems(result.items);
      setHasMore(result.hasMore);
      setPage(1);
      watchTitles(result.items);
    }).catch(reason => {
      if (!request.signal.aborted) setError(reason instanceof Error ? reason.message : "History unavailable");
    }).finally(() => { if (!request.signal.aborted) setLoading(false); });
    return () => {
      request.abort();
      clearTimeout(titleTimer);
      generation.current += 1;
    };
  }, [load, refresh, revision]);

  async function loadMore() {
    if (loading || busy) return;
    const request = generation.current;
    setLoading(true);
    setError(null);
    try {
      const result = await load(page + 1);
      if (request !== generation.current) return;
      setItems(previous => [...new Map([...previous, ...result.items].map(item => [item.id, item])).values()]);
      setHasMore(result.hasMore);
      setPage(value => value + 1);
    } catch (reason) {
      if (request === generation.current) setError(reason instanceof Error ? reason.message : "Could not load more chats");
    } finally {
      if (request === generation.current) setLoading(false);
    }
  }

  async function select(id: string) {
    if (busy) return;
    const request = generation.current;
    setPending(true);
    try { await onSelect(id); }
    catch (reason) { if (request === generation.current) setError(reason instanceof Error ? reason.message : "Could not open chat"); }
    finally { if (request === generation.current) setPending(false); }
  }

  return <div className="flex h-full min-h-0 flex-col overflow-y-auto p-3">
    <div className="mb-2 flex items-center justify-between text-sm text-muted-foreground">
      <span>{title}</span>
      <div className="flex shrink-0 items-center gap-1">
        <Button variant="ghost" size="icon" disabled={loading || busy} aria-label="Refresh assistant history" onClick={() => setRefresh(n => n + 1)}><RefreshCw className="h-4 w-4" aria-hidden /></Button>
        {headerActions}
      </div>
    </div>
    {loading && !items.length ? <p role="status" className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground"><LoaderCircle className="h-4 w-4 animate-spin" aria-hidden />Loading history…</p> : null}
    <ul aria-label={listLabel} className="space-y-1">
      {items.map(item => <li key={item.id} className={cn("group/history flex items-center rounded-lg border border-transparent", selectedId === item.id ? "border-border bg-accent" : "hover:bg-accent/50")}>
        <button type="button" disabled={busy} aria-current={selectedId === item.id ? "true" : undefined}
          aria-label={item.title} className="flex min-w-0 flex-1 items-center gap-3 rounded-lg p-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50" onClick={() => void select(item.id)}>
          <MessageSquare className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0"><span className="block truncate text-sm font-medium">{item.title}</span>
            {item.updatedAt ? <time dateTime={item.updatedAt} className="mt-1 block text-xs text-muted-foreground">{new Date(item.updatedAt).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}</time> : null}
          </span>
        </button>
        {renderActions ? <div className="mr-2 flex shrink-0 items-center opacity-0 transition-opacity group-hover/history:opacity-100 group-focus-within/history:opacity-100 [@media(hover:none)]:opacity-100">
          {renderActions(item, () => setRefresh(n => n + 1), busy)}
        </div> : null}
      </li>)}
    </ul>
    {error ? <div role="alert" className="space-y-2 p-3 text-sm text-destructive"><p>{error}</p><Button variant="outline" size="sm" disabled={loading || busy} onClick={() => setRefresh(n => n + 1)}>Retry</Button></div> : null}
    {!loading && !error && !items.length ? <p className="p-3 text-center text-sm text-muted-foreground">{hasMore ? "No matching chats on this page. Load more to continue." : "Your conversations will appear here after you send a message."}</p> : null}
    {hasMore && !error ? <Button variant="ghost" className="mt-3 w-full" disabled={loading || busy} onClick={() => void loadMore()}>{loading ? "Loading…" : "Load more chats"}</Button> : null}
  </div>;
}
