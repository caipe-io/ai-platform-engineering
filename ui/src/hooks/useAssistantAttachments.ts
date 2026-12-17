import { useCallback, useEffect, useState } from "react";

import { AGENTIC_APP_RUNTIME_BASE } from "@/lib/agentic-apps/runtime";
import { encodedFileError, parseAttachmentPolicy, type AttachmentPolicy } from "@/lib/assistant-attachments";
import type { InputFile } from "@/lib/file-attachments";

/** Only installed apps advertising assistant-attachments-v1 receive a discovery request. */
export function useAssistantAttachments(path?: string) {
  const [loaded, setLoaded] = useState<{ path: string; policy?: AttachmentPolicy }>();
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
    const timer = setTimeout(() => {
      controller.abort();
      setLoaded({ path });
    }, 10_000);
    void fetch(path, { signal: controller.signal, redirect: "error", cache: "no-store" })
      .then(async response => {
        if (!response.ok) throw new Error("Attachment support unavailable");
        const policy = parseAttachmentPolicy(await response.json());
        if (!controller.signal.aborted) setLoaded({ path, policy });
      }).catch(() => {
        if (!controller.signal.aborted) setLoaded({ path });
      }).finally(() => clearTimeout(timer));
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [path, validPath, attempt]);

  const current = path && loaded?.path === path ? loaded : undefined;
  const policy = current?.policy;
  const pending = Boolean(validPath && !current);
  const error = path && !pending && !policy ? "File support is unavailable. Try again or send text only." : undefined;
  const checkFiles = useCallback((files: InputFile[]) => {
    if (!files.length) return;
    if (pending) return "Checking supported attachments…";
    return error ?? (policy && encodedFileError(policy, files));
  }, [pending, error, policy]);
  return { policy, pending, error, checkFiles, retry };
}
