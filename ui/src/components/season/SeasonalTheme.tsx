"use client";

import { Ghost, Leaf, Snowflake, Sparkles, Star, TreePine } from "lucide-react";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

import { seasonalThemes, readSeasonalTheme, seasonalThemeChanged, type SeasonalThemeId } from "@/lib/seasonal-theme";
import { Button } from "@/components/ui/button";

// Decorations adapted from the Apache-2.0-licensed vaesposito/TOME-updatedUX prototype.
const preferenceKey = "caipe.seasonal-theme";
const looks = {
  celebration: { icon: Sparkles, particle: Star, bulbs: ["#e8c765", "#69b4aa", "#de9ba8", "#a897da"] },
  holidays: { particle: Snowflake, icon: Snowflake, bulbs: ["#77adc6", "#c8e0ec", "#e4c58d", "#87aaba"] },
  halloween: { particle: Leaf, icon: Ghost, bulbs: ["#f19848", "#a48ad2", "#ffbc68", "#81729e"] },
  christmas: { particle: Snowflake, icon: TreePine, bulbs: ["#e23b4a", "#3d9a62", "#f6d7a2", "#7eb6ff"] },
};

const SeasonalContext = createContext<{ theme: Exclude<SeasonalThemeId, "off">; enabled: boolean; toggle: () => void } | null>(null);

export function SeasonalTheme({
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
  const [theme, setTheme] = useState<SeasonalThemeId>("off");
  const [preference, setPreference] = useState<SeasonalThemeId>("off");

  useEffect(() => {
    if (!inScope) return;
    let current: AbortController;
    async function refresh() {
      current?.abort();
      const request = new AbortController();
      current = request;
      try {
        const res = await fetch("/api/platform/features", { cache: "no-store", signal: request.signal });
        const payload = res.ok ? await res.json() : null;
        if (!request.signal.aborted) setTheme(readSeasonalTheme(payload?.data?.seasonal_theme));
      } catch {
        if (!request.signal.aborted) setTheme("off");
      }
    }
    void refresh();
    const timer = window.setInterval(refresh, 60_000);
    window.addEventListener("focus", refresh);
    window.addEventListener(seasonalThemeChanged, refresh);
    return () => {
      current?.abort();
      setTheme("off");
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      window.removeEventListener(seasonalThemeChanged, refresh);
    };
  }, [inScope]);

  useEffect(() => {
    if (!configured) return;
    function syncPreference() {
      let saved: string | null = null;
      try {
        saved = window.localStorage.getItem(preferenceKey);
      } catch {
        // Storage is optional. The switch still works during this visit.
      }
      setPreference(readSeasonalTheme(saved));
    }
    syncPreference();
    function onStorage(event: StorageEvent) {
      if (event.key === preferenceKey || event.key === null) syncPreference();
    }
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [configured]);

  function toggle() {
    const next = preference === theme ? "off" : theme;
    setPreference(next);
    try {
      window.localStorage.setItem(preferenceKey, next);
    } catch {
      // The current shell retains the in-memory choice.
    }
  }

  return (
    <SeasonalContext.Provider value={inScope && theme !== "off" ? { theme, enabled: preference === theme, toggle } : null}>
      {children}
    </SeasonalContext.Provider>
  );
}

export function SeasonalSwitch() {
  const selection = useContext(SeasonalContext);
  if (!selection) return null;
  const Icon = looks[selection.theme].icon;
  const label = seasonalThemes[selection.theme];
  return (
    <Button
      type="button"
      variant="ghost"
      aria-pressed={selection.enabled}
      title={label + " decorations"}
      onClick={selection.toggle}
      className="h-8 gap-1.5 rounded-full border px-2 text-xs font-semibold aria-pressed:border-primary/60 aria-pressed:bg-primary/15"
    >
      <Icon aria-hidden="true" className="size-4" />
      <span className="sr-only sm:not-sr-only">{label}</span>
    </Button>
  );
}

export function SeasonalMark({ children }: { children: ReactNode }) {
  const selection = useContext(SeasonalContext);
  if (!selection?.enabled) return <>{children}</>;
  const Icon = looks[selection.theme].icon;
  return (
    <span className="relative inline-flex shrink-0">
      {children}
      {selection.theme === "christmas" ? <svg viewBox="0 0 96 72" aria-hidden="true" className="pointer-events-none absolute left-1/2 top-0 h-3/5 w-3/4 -translate-x-1/2 -translate-y-1/4">
        <path d="M16 52C20 22 36 6 62 20C74 28 78 14 84 12C86 26 74 34 66 38C76 46 50 58 18 58Z" fill="#e23b4a" />
        <path d="M28 34C36 18 52 16 64 26" fill="none" stroke="white" strokeOpacity=".45" strokeWidth="2" />
        <ellipse cx="36" cy="56" rx="26" ry="8" fill="#f4f7fb" />
        <circle cx="82" cy="16" r="8" fill="#f4f7fb" />
      </svg> : <Icon aria-hidden="true" className="pointer-events-none absolute -right-1 -top-1 size-1/2 rounded-full bg-background text-foreground" />}
    </span>
  );
}

export function SeasonalLights() {
  const selection = useContext(SeasonalContext);
  if (!selection?.enabled) return null;
  const { bulbs } = looks[selection.theme];
  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-x-3 bottom-0 flex h-2 justify-between border-t border-foreground/25">
      {Array.from({ length: 22 }, (_, i) => (
        <span key={i} className="size-2 rounded-full bg-current shadow-[0_0_6px_currentColor]" style={{ color: bulbs[i % bulbs.length] }} />
      ))}
    </div>
  );
}

// Stagger the particles across the canvas, including when motion is reduced.
const particles = [
  [4, 8, 14, 0, 18], [12, 28, 10, 4, 22], [21, 14, 16, 9, 20],
  [33, 42, 11, 2, 24], [41, 18, 18, 12, 19], [52, 36, 12, 6, 21],
  [63, 10, 15, 15, 17], [71, 48, 9, 3, 23], [78, 22, 17, 8, 20],
  [88, 16, 12, 11, 18], [94, 40, 14, 5, 22], [17, 62, 10, 14, 25],
  [57, 68, 13, 7, 19], [84, 72, 11, 1, 21],
];

export function SeasonalBackdrop() {
  const selection = useContext(SeasonalContext);
  if (!selection?.enabled) return null;
  const Particle = looks[selection.theme].particle;
  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-0 -z-10 overflow-hidden text-foreground/30">
      {particles.map(([x, y, size, delay, duration]) => (
        <Particle key={x} strokeWidth={1.4} width={size} height={size} className="seasonal-particle absolute"
          style={{ left: x + "%", top: y + "%", animationDelay: -delay + "s", animationDuration: duration + "s" }} />
      ))}
    </div>
  );
}
