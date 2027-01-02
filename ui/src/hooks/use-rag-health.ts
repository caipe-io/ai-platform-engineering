"use client";

import { getHealthStatus } from "@/components/rag/api";
import { config } from "@/lib/config";
import { useCallback,useEffect,useRef,useState } from "react";

export type HealthStatus = "checking" | "connected" | "disconnected";

const POLL_INTERVAL_MS = 30000; // 30 seconds

interface CleanupConfig {
  enabled: boolean;
  interval_seconds: number;
  last_cleanup: number | null;
}

interface UseRAGHealthResult {
  status: HealthStatus;
  url: string;
  lastChecked: Date | null;
  secondsUntilNextCheck: number;
  graphRagEnabled: boolean;
  cleanupConfig: CleanupConfig | null;
  checkNow: () => void;
}

/**
 * Hook to check RAG server health status
 * Polls every 30 seconds to check if RAG server is healthy
 * Returns "disconnected" immediately if RAG is disabled via config
 */
export function useRAGHealth(): UseRAGHealthResult {
  const [status, setStatus] = useState<HealthStatus>("checking");
  const [lastChecked, setLastChecked] = useState<Date | null>(null);
  const [secondsUntilNextCheck, setSecondsUntilNextCheck] = useState(0);
  const [graphRagEnabled, setGraphRagEnabled] = useState<boolean>(true);
  const [cleanupConfig, setCleanupConfig] = useState<CleanupConfig | null>(null);
  const nextCheckTimeRef = useRef<number>(0);
  const url = config.ragUrl;
  const ragEnabled = config.ragEnabled;

  const checkHealth = useCallback(() => {
    if (!ragEnabled) return;

    void getHealthStatus()
      .then((data) => {
        if (data.status === "healthy") {
          setStatus("connected");
          setGraphRagEnabled(data.config?.graph_rag_enabled ?? true);
          if (data.config?.cleanup) {
            setCleanupConfig(data.config.cleanup);
          }
        } else {
          setStatus("disconnected");
        }
      })
      .catch((error) => {
        console.error("[RAG] Error checking health:", error);
        setStatus("disconnected");
      })
      .finally(() => {
        setLastChecked(new Date());
        nextCheckTimeRef.current = Date.now() + POLL_INTERVAL_MS;
      });
  }, [ragEnabled]);

  // Update countdown timer every second
  useEffect(() => {
    const countdownInterval = setInterval(() => {
      const remaining = Math.max(0, Math.ceil((nextCheckTimeRef.current - Date.now()) / 1000));
      setSecondsUntilNextCheck(remaining);
    }, 1000);

    return () => clearInterval(countdownInterval);
  }, []);

  useEffect(() => {
    if (!ragEnabled) return;

    // Check immediately on mount
    void checkHealth();

    // Set up 30-second polling interval
    const interval = setInterval(checkHealth, POLL_INTERVAL_MS);

    return () => clearInterval(interval);
  }, [checkHealth, ragEnabled]);

  return {
    status: ragEnabled ? status : "disconnected",
    url,
    lastChecked,
    secondsUntilNextCheck,
    graphRagEnabled,
    cleanupConfig,
    checkNow: checkHealth,
  };
}
