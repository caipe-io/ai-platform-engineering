"use client";

import { useCallback, useEffect, useRef, useState } from "react";

const POLL_INTERVAL_MS = 2_000;

/** One outstanding mutation owns the view. Discard polls started before it. */
export function useRagAdminStatus<T>(endpoint: string, shouldPoll: (status: T) => boolean, failure: string) {
  const [status, setStatus] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [checking, setChecking] = useState(false);
  const [starting, setStarting] = useState(false);
  const latest = useRef(0);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    const requestId = ++latest.current;
    try {
      const response = await fetch(endpoint, { cache: "no-store", signal });
      if (!response.ok) {
        if (!signal?.aborted && requestId === latest.current && [401, 403, 404, 409].includes(response.status)) {
          setStatus(null);
          setUnavailable(true);
        }
        if (response.status === 503) {
          const problem = await response.json().catch(() => null);
          if (problem?.code === "RAG_ADMIN_TRANSPORT") {
            if (!signal?.aborted && requestId === latest.current) {
              setStatus(null);
              setError("Configure HTTPS for RAG administration or verify the exact mesh mTLS origin, then refresh status.");
            }
            return;
          }
        }
        throw new Error();
      }
      const { data } = await response.json() as { data: T };
      if (signal?.aborted || requestId !== latest.current) return;
      setUnavailable(false);
      setStatus(data);
      setError(null);
      return data;
    } catch {
      if (!signal?.aborted && requestId === latest.current) setError(failure);
    }
  }, [endpoint, failure]);

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);

  const polling = !!status && shouldPoll(status);
  useEffect(() => {
    if (!polling || checking || starting) return;
    const controller = new AbortController();
    let timer = window.setTimeout(poll, POLL_INTERVAL_MS);
    async function poll() {
      const next = await refresh(controller.signal);
      if (!controller.signal.aborted && (!next || shouldPoll(next))) {
        timer = window.setTimeout(poll, POLL_INTERVAL_MS);
      }
    }
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [polling, checking, starting, refresh, shouldPoll]);

  async function checkStatus() {
    setChecking(true);
    try {
      await refresh();
    } finally {
      setChecking(false);
    }
  }

  async function post(body: object) {
    ++latest.current;
    setStarting(true);
    setError(null);
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error();
      const { data } = await response.json() as { data: T };
      setUnavailable(false);
      setStatus(data);
      return { accepted: true, data };
    } catch {
      return { accepted: false, data: await refresh() };
    } finally {
      setStarting(false);
    }
  }

  return { status, unavailable, error, setError, starting, checking, checkStatus, post };
}
