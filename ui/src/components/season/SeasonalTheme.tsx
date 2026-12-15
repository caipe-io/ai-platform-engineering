"use client";

import { Ghost, Leaf, Snowflake, Sparkles, Star, Sun, TreePalm } from "lucide-react";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

import { seasonalThemes, readSeasonalTheme, seasonalThemeChanged, type SeasonalThemeId } from "@/lib/seasonal-theme";
import { Button } from "@/components/ui/button";

// Decorations adapted from the Apache-2.0-licensed vaesposito/TOME-updatedUX prototype.
const preferenceKey = "caipe.seasonal-theme";
type ThemePreferences = Partial<Record<Exclude<SeasonalThemeId, "off">, boolean>>;
const looks = {
  celebration: { icon: Sparkles, particle: Star, bulbs: ["#e8c765", "#69b4aa", "#de9ba8", "#a897da"] },
  halloween: { particle: Leaf, icon: Ghost, bulbs: ["#f19848", "#a48ad2", "#ffbc68", "#81729e"] },
  tropical: { icon: TreePalm, particle: Sun, bulbs: ["#20b9ae", "#ff946f", "#ffd166", "#55b981"] },
  holidays: { icon: Snowflake, particle: Snowflake, bulbs: ["#90c9ff", "#f9dda4", "#a6dedb", "#dfedff"] },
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
  const [policy, setPolicy] = useState<{ theme: SeasonalThemeId; defaultOn: boolean } | null>(null);
  const [preferences, setPreferences] = useState<ThemePreferences>({});
  const theme = policy?.theme ?? "off";
  const enabled = theme !== "off" && (preferences[theme] ?? policy?.defaultOn ?? false);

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
        if (!request.signal.aborted) {
          setPolicy({
            theme: readSeasonalTheme(payload?.data?.seasonal_theme),
            defaultOn: payload?.data?.seasonal_theme_default_on === true,
          });
        }
      } catch {
        if (!request.signal.aborted) setPolicy(null);
      }
    }
    void refresh();
    const timer = window.setInterval(refresh, 60_000);
    window.addEventListener("focus", refresh);
    window.addEventListener(seasonalThemeChanged, refresh);
    return () => {
      current?.abort();
      setPolicy(null);
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      window.removeEventListener(seasonalThemeChanged, refresh);
    };
  }, [inScope]);

  useEffect(() => {
    if (!configured) return;
    function syncPreference() {
      try {
        const saved: ThemePreferences = {};
        const previousTheme = readSeasonalTheme(window.localStorage.getItem(preferenceKey));
        if (previousTheme !== "off") saved[previousTheme] = true;
        for (const event of Object.keys(looks) as (keyof typeof looks)[]) {
          const choice = window.localStorage.getItem(`${preferenceKey}.${event}`);
          if (choice === "on" || choice === "off") saved[event] = choice === "on";
        }
        setPreferences(saved);
      } catch {
        // Storage is optional. The switch still works during this visit.
      }
    }
    syncPreference();
    function onStorage(event: StorageEvent) {
      if (event.key === null || event.key === preferenceKey || event.key.startsWith(preferenceKey + ".")) syncPreference();
    }
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [configured]);

  function toggle() {
    if (theme === "off") return;
    const next = !enabled;
    setPreferences(current => ({ ...current, [theme]: next }));
    try {
      window.localStorage.setItem(`${preferenceKey}.${theme}`, next ? "on" : "off");
    } catch {
      // The current shell retains the in-memory choice.
    }
  }

  return (
    <SeasonalContext.Provider value={inScope && theme !== "off" ? { theme, enabled, toggle } : null}>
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
      {selection.theme === "holidays" ? (
        <svg
          viewBox="0 0 96 72"
          aria-hidden="true"
          focusable="false"
          data-testid="seasonal-santa-hat"
          className="pointer-events-none absolute left-1/2 top-0 h-3/5 w-3/4 -translate-x-1/2 -translate-y-1/4"
        >
          <path d="M16 52 C20 22 36 6 62 20 C74 28 78 14 84 12 C86 26 74 34 66 38 C76 46 50 58 18 58 Z" fill="#E23B4A" />
          <path d="M28 34 C36 18 52 16 64 26" fill="none" stroke="#F8FBFF" strokeOpacity="0.45" strokeWidth="2" />
          <ellipse cx="36" cy="56" rx="26" ry="8" fill="#F4F7FB" />
          <ellipse cx="30" cy="54" rx="10" ry="3" fill="#FFFFFF" fillOpacity="0.65" />
          <circle cx="82" cy="16" r="8" fill="#F4F7FB" />
          <circle cx="79" cy="13" r="2.2" fill="#FFFFFF" fillOpacity="0.8" />
        </svg>
      ) : (
        <Icon aria-hidden="true" className="pointer-events-none absolute -right-1 -top-1 size-1/2 rounded-full bg-background text-foreground" />
      )}
    </span>
  );
}

export function SeasonalLights() {
  const selection = useContext(SeasonalContext);
  if (!selection?.enabled) return null;
  const { bulbs } = looks[selection.theme];
  return (
    <div
      aria-hidden="true"
      data-season={selection.theme}
      className="seasonal-lights pointer-events-none absolute inset-x-3 bottom-0 flex h-2 justify-between border-t border-foreground/25"
    >
      {Array.from({ length: 22 }, (_, i) => (
        <span key={i} className="seasonal-bulb size-2 rounded-full bg-current shadow-[0_0_6px_currentColor]" style={{ color: bulbs[i % bulbs.length] }} />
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

// A second layer adds depth with larger flakes and different drift speeds.
const winterParticles = [
  [3, 34, 19, 14, 27], [8, 53, 25, 8, 29], [13, 12, 18, 11, 20],
  [18, 37, 15, 3, 19], [23, 69, 22, 7, 27], [27, 7, 16, 19, 24],
  [39, 57, 25, 16, 28], [43, 77, 18, 17, 22], [46, 31, 15, 3, 20],
  [59, 15, 26, 13, 24], [65, 65, 22, 1, 25], [69, 32, 17, 11, 20],
  [75, 8, 23, 8, 29], [83, 43, 18, 16, 23], [90, 68, 25, 18, 27],
  [93, 7, 17, 6, 21], [97, 31, 22, 14, 24],
];

export function SeasonalBackdrop() {
  const selection = useContext(SeasonalContext);
  if (!selection?.enabled) return null;
  const Particle = looks[selection.theme].particle;
  const isWinter = selection.theme === "holidays";
  const backdropParticles = isWinter ? [...particles, ...winterParticles] : particles;
  return (
    <div
      aria-hidden="true"
      data-season={selection.theme}
      className="seasonal-backdrop pointer-events-none absolute inset-0 -z-10 overflow-hidden text-foreground/30"
    >
      {backdropParticles.map(([x, y, size, delay, duration]) => (
        <Particle key={x} strokeWidth={isWinter ? 1.25 : 1.4} width={size} height={size} className="seasonal-particle absolute"
          style={{ left: x + "%", top: y + "%", animationDelay: -delay + "s", animationDuration: duration + "s" }} />
      ))}
    </div>
  );
}
