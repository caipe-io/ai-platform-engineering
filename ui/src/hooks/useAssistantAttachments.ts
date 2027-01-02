import { useCallback, useEffect, useState } from "react";

import { AGENTIC_APP_RUNTIME_BASE } from "@/lib/agentic-apps/runtime";
import { encodedFileError, parseAttachmentPolicy, type AttachmentPolicy } from "@/lib/assistant-attachments";
import type { InputFile } from "@/lib/file-attachments";

// Only the last validated policy is held in memory. Never cache bytes, and
// never use this fallback for a new upload or a denied discovery request.
interface CachedPolicy { path: string; scope: string; policy: AttachmentPolicy; expires: number }
let lastPolicy: CachedPolicy | undefined;

/** Only installed apps advertising assistant-attachments-v1 receive a discovery request. */
export function useAssistantAttachments(path?: string, scope?: string) {
  const [loaded, setLoaded] = useState<{ path: string; scope?: string; policy?: AttachmentPolicy; replay?: CachedPolicy }>();
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => {
    setLoaded(undefined);
    setAttempt(value => value + 1);
  }, []);
  // Only server-projected runtime routes may receive a credentialed GET.
  const validPath = path?.startsWith(AGENTIC_APP_RUNTIME_BASE + "/") &&
    !/[?#\\]/.test(path) && !/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(path) && !/%2f|%5c/i.test(path);
  useEffect(() => {
    if (!path || !validPath) return;
    const controller = new AbortController();
    const unavailable = () => {
      const cached = lastPolicy;
      const replay = scope && cached?.path === path && cached.scope === scope && cached.expires > Date.now()
        ? cached : undefined;
      setLoaded({ path, scope, replay });
    };
    const timer = setTimeout(() => {
      controller.abort();
      unavailable();
    }, 10_000);
    void fetch(path, { signal: controller.signal, redirect: "error", cache: "no-store" })
      .then(async response => {
        if (controller.signal.aborted) return;
        if (response.status >= 500) return unavailable();
        const policy = response.ok ? parseAttachmentPolicy(await response.json()) : undefined;
        if (controller.signal.aborted) return;
        if (scope && policy) lastPolicy = { path, scope, policy, expires: Date.now() + 300_000 };
        else if (lastPolicy?.path === path && lastPolicy.scope === scope) lastPolicy = undefined;
        setLoaded({ path, scope, policy });
      }).catch(() => {
        if (controller.signal.aborted) return;
        if (lastPolicy?.path === path && lastPolicy.scope === scope) lastPolicy = undefined;
        setLoaded({ path, scope });
      }).finally(() => clearTimeout(timer));
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [path, validPath, attempt, scope]);

  const current = path && loaded?.path === path && loaded.scope === scope ? loaded : undefined;
  const policy = current?.policy;
  const pending = Boolean(validPath && !current);
  const error = path && !pending && !policy ? "File support is unavailable. Try again or send text only." : undefined;
  const replayEntry = current?.replay;
  const replayPolicy = replayEntry?.policy;
  const checkFiles = useCallback((files: InputFile[], replay = false) => {
    if (!files.length) return;
    if (pending) return "Checking supported attachments…";
    if (replay && replayEntry && replayEntry === lastPolicy && replayEntry.expires > Date.now()) {
      return encodedFileError(replayEntry.policy, files);
    }
    return error ?? (policy && encodedFileError(policy, files));
  }, [pending, error, policy, replayEntry]);
  return { policy, replayPolicy, pending, error, checkFiles, retry };
}
