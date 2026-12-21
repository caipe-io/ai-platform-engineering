"use client";

import { Snowflake } from "lucide-react";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

import {
  readSeasonalSnowStyle, readSeasonalTheme, seasonalThemeChanged, seasonalThemes,
  type SeasonalSnowStyle, type SeasonalThemeId,
} from "@/lib/seasonal-theme";
import { SettingsSwitch } from "@/components/settings/shared/SettingsSwitch";

// Decorations adapted from the Apache-2.0-licensed vaesposito/TOME-updatedUX prototype.
const legacyPreferenceKey = "caipe.seasonal-theme";
const preferenceKey = "caipe.seasonal-theme.holidays";
const bulbs = ["#E23B4A", "#3D9A62", "#F6D7A2", "#7EB6FF"];

const SeasonalContext = createContext<{
  enabled: boolean;
  showDecorations: boolean;
  snowStyle: SeasonalSnowStyle;
  setEnabled: (enabled: boolean) => void;
} | null>(null);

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
  // Users can control a scoped theme from Appearance even when that page has no decorations.
  const shouldLoadPolicy = configured && (inScope || pathname === "/settings/appearance");
  const [policy, setPolicy] = useState<{ theme: SeasonalThemeId; defaultOn: boolean; snowStyle: SeasonalSnowStyle } | null>(null);
  const [preference, setPreference] = useState<boolean | null>(null);
  const theme = policy?.theme ?? "off";
  const enabled = preference ?? policy?.defaultOn ?? false;

  useEffect(() => {
    if (!shouldLoadPolicy) return;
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
            snowStyle: readSeasonalSnowStyle(payload?.data?.seasonal_snow_style),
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
  }, [shouldLoadPolicy]);

  useEffect(() => {
    if (!configured) return;
    function syncPreference() {
      try {
        const saved = window.localStorage.getItem(preferenceKey);
        const legacy = window.localStorage.getItem(legacyPreferenceKey);
        setPreference(saved === "on" || saved === "off" ? saved === "on" : legacy === "holidays" ? true : null);
      } catch {
        // Storage is optional. The switch still works during this visit.
      }
    }
    syncPreference();
    function onStorage(event: StorageEvent) {
      if (event.key === null || event.key === preferenceKey || event.key === legacyPreferenceKey) syncPreference();
    }
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [configured]);

  function setEnabled(next: boolean) {
    if (theme === "off") return;
    setPreference(next);
    try {
      window.localStorage.setItem(preferenceKey, next ? "on" : "off");
    } catch {
      // The current shell retains the in-memory choice.
    }
  }

  return (
    <SeasonalContext.Provider value={shouldLoadPolicy && policy && theme !== "off" ? {
      enabled,
      showDecorations: inScope && enabled,
      snowStyle: policy.snowStyle,
      setEnabled,
    } : null}>
      {children}
    </SeasonalContext.Provider>
  );
}

export function SeasonalThemePreference() {
  const selection = useContext(SeasonalContext);
  if (!selection) return null;
  const label = seasonalThemes.holidays;
  return (
    <div className="mt-3 flex items-center justify-between gap-4 border-t border-border pt-3">
      <span className="text-sm font-medium">{label}</span>
      <SettingsSwitch checked={selection.enabled} label={label} onCheckedChange={selection.setEnabled} />
    </div>
  );
}

export function SeasonalMark({ children }: { children: ReactNode }) {
  const selection = useContext(SeasonalContext);
  if (!selection?.showDecorations) return <>{children}</>;
  return (
    <span className="relative inline-flex shrink-0">
      {children}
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
    </span>
  );
}

export function SeasonalLights() {
  const selection = useContext(SeasonalContext);
  if (!selection?.showDecorations) return null;
  return (
    <div
      aria-hidden="true"
      className="seasonal-lights pointer-events-none absolute inset-x-0 -bottom-1.5 z-40 h-4"
    >
      <div className="absolute inset-x-3 top-0 h-px bg-foreground/25" />
      <div className="flex h-full items-start justify-between px-3">
        {Array.from({ length: 22 }, (_, index) => {
          const color = bulbs[index % bulbs.length];
          return (
            <span
              key={index}
              className="mt-0.5 size-2 rounded-full"
              style={{ background: color, boxShadow: `0 0 6px ${color}` }}
            />
          );
        })}
      </div>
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

export function SeasonalSnow() {
  const selection = useContext(SeasonalContext);
  if (!selection?.showDecorations) return null;
  return (
    <div
      aria-hidden="true"
      className="seasonal-snow-overlay pointer-events-none absolute inset-0 z-30 overflow-hidden text-foreground/30"
      data-snow-style={selection.snowStyle}
    >
      {[...particles, ...winterParticles].map(([x, y, size, delay, duration]) => {
        const style = { left: x + "%", top: y + "%", animationDelay: -delay + "s", animationDuration: duration + "s" };
        const className = "seasonal-particle absolute";
        if (selection.snowStyle === "light") {
          const diameter = Math.round(size / 3);
          return <span key={x} className={className} style={{ ...style, width: diameter, height: diameter }} />;
        }
        return <Snowflake key={x} strokeWidth={1.25} width={size} height={size} className={className} style={style} />;
      })}
    </div>
  );
}
