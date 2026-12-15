"use client";

import { TreePine } from "lucide-react";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";

// Decorations adapted from the Apache-2.0-licensed vaesposito/TOME-updatedUX prototype.
const preferenceKey = "caipe.christmas-look";
const ChristmasContext = createContext<{ enabled: boolean; toggle: () => void } | null>(null);

export function ChristmasTheme({
  children, pathname, route,
}: {
  children: ReactNode;
  pathname: string | null;
  route: string;
}) {
  const scope = route?.trim() ?? "";
  const prefix = scope.replace(/\/+$/, "") || "/";
  const configured = scope.startsWith("/");
  const inScope = configured && pathname !== null &&
    (prefix === "/" || pathname === prefix || pathname.startsWith(prefix + "/"));
  // Server output and the first render agree even when the host rewrites a route.
  const [enabled, setEnabled] = useState<boolean | null>(null);

  useEffect(() => {
    if (!configured) return;
    function syncPreference() {
      let saved: string | null = null;
      try {
        saved = window.localStorage.getItem(preferenceKey);
      } catch {
        // Storage is optional. The switch still works during this visit.
      }
      setEnabled(saved === "on");
    }
    syncPreference();
    function onStorage(event: StorageEvent) {
      if (event.key === preferenceKey || event.key === null) syncPreference();
    }
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [configured]);

  function toggle() {
    setEnabled(!enabled);
    try {
      window.localStorage.setItem(preferenceKey, enabled ? "off" : "on");
    } catch {
      // The current shell retains the in-memory choice.
    }
  }

  return (
    <ChristmasContext.Provider value={inScope && enabled !== null ? { enabled, toggle } : null}>
      {children}
    </ChristmasContext.Provider>
  );
}

export function ChristmasSwitch() {
  const theme = useContext(ChristmasContext);
  if (!theme) return null;
  return (
    <Button
      type="button"
      variant="ghost"
      aria-pressed={theme.enabled}
      title="Christmas decorations"
      onClick={theme.toggle}
      className="h-8 gap-1.5 rounded-full border px-2 text-xs font-semibold aria-pressed:border-red-500/60 aria-pressed:bg-red-500/15"
    >
      <TreePine aria-hidden="true" className="size-4" />
      <span className="sr-only sm:not-sr-only">Christmas</span>
    </Button>
  );
}

export function ChristmasHat({ children }: { children: ReactNode }) {
  if (!useContext(ChristmasContext)?.enabled) return <>{children}</>;
  return (
    <span className="relative inline-flex shrink-0">
      {children}
      <svg viewBox="0 0 96 72" aria-hidden="true" className="pointer-events-none absolute left-1/2 top-0 h-3/5 w-3/4 -translate-x-1/2 -translate-y-1/4">
        <path d="M16 52C20 22 36 6 62 20C74 28 78 14 84 12C86 26 74 34 66 38C76 46 50 58 18 58Z" fill="#e23b4a" />
        <path d="M28 34C36 18 52 16 64 26" fill="none" stroke="white" strokeOpacity=".45" strokeWidth="2" />
        <ellipse cx="36" cy="56" rx="26" ry="8" fill="#f4f7fb" />
        <circle cx="82" cy="16" r="8" fill="#f4f7fb" />
      </svg>
    </span>
  );
}

const bulbs = ["#e23b4a", "#3d9a62", "#f6d7a2", "#7eb6ff"];

export function ChristmasLights() {
  if (!useContext(ChristmasContext)?.enabled) return null;
  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-x-3 bottom-0 flex h-2 justify-between border-t border-foreground/25">
      {Array.from({ length: 22 }, (_, i) => (
        <span key={i} className="size-2 rounded-full bg-current shadow-[0_0_6px_currentColor]" style={{ color: bulbs[i % bulbs.length] }} />
      ))}
    </div>
  );
}

// Stagger the flakes across the canvas, including when motion is reduced.
const flakes = [
  [4, 8, 14, 0, 18], [12, 28, 10, 4, 22], [21, 14, 16, 9, 20],
  [33, 42, 11, 2, 24], [41, 18, 18, 12, 19], [52, 36, 12, 6, 21],
  [63, 10, 15, 15, 17], [71, 48, 9, 3, 23], [78, 22, 17, 8, 20],
  [88, 16, 12, 11, 18], [94, 40, 14, 5, 22], [17, 62, 10, 14, 25],
  [57, 68, 13, 7, 19], [84, 72, 11, 1, 21],
];

export function ChristmasSnow() {
  if (!useContext(ChristmasContext)?.enabled) return null;
  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-0 -z-10 overflow-hidden text-foreground/30">
      {flakes.map(([x, y, size, delay, duration]) => (
        <svg key={x} viewBox="0 0 24 24" width={size} height={size} className="christmas-snowflake absolute"
          style={{ left: x + "%", top: y + "%", animationDelay: -delay + "s", animationDuration: duration + "s" }}>
          <path d="M12 2v20M2 12h20M5 5l14 14M19 5 5 19" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
      ))}
    </div>
  );
}
