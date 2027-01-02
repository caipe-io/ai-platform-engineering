"use client";

import { useEffect, useState } from "react";
import { SettingsCard } from "@/components/settings/shared/SettingsCard";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { getConfig } from "@/lib/config";
import {
  isSeasonalSnowStyle, isSeasonalTheme, readSeasonalSnowStyle, readSeasonalTheme,
  seasonalSnowStyles, seasonalThemeChanged, seasonalThemes, type SeasonalSnowStyle, type SeasonalThemeId,
} from "@/lib/seasonal-theme";

type ThemeSettings = { theme: SeasonalThemeId; defaultOn: boolean; snowStyle: SeasonalSnowStyle };
type ThemePatch = Partial<{
  seasonal_theme: SeasonalThemeId;
  seasonal_theme_default_on: boolean;
  seasonal_snow_style: SeasonalSnowStyle;
}>;

export function SeasonalThemeSettings({ readOnly = false }: { readOnly?: boolean }) {
  const [saved, setSaved] = useState<ThemeSettings | null>(null);
  const [draft, setDraft] = useState<ThemeSettings>({ theme: "off", defaultOn: false, snowStyle: "snowflakes" });
  const [saving, setSaving] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState<ThemePatch>({});
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const route = getConfig("seasonalThemePath")?.trim();
  // Retry fields from an unconfirmed save even if the draft matches the old snapshot.
  const eventChanged = saved?.theme !== draft.theme || unconfirmed.seasonal_theme !== undefined;
  const defaultChanged = saved?.defaultOn !== draft.defaultOn || unconfirmed.seasonal_theme_default_on !== undefined;
  const snowChanged = saved?.snowStyle !== draft.snowStyle || unconfirmed.seasonal_snow_style !== undefined;
  const unchanged = !eventChanged && !defaultChanged && !snowChanged;
  const disabled = readOnly || saved === null || saving;

  useEffect(() => {
    const request = new AbortController();
    async function load() {
      try {
        const response = await fetch("/api/admin/platform-config", { cache: "no-store", signal: request.signal });
        const payload = await response.json();
        if (!response.ok || !payload.success) throw new Error("Could not load the seasonal theme.");
        if (request.signal.aborted) return;
        const theme = readSeasonalTheme(payload.data.seasonal_theme);
        const value = {
          theme,
          defaultOn: theme !== "off" && payload.data.seasonal_theme_default_on === true,
          snowStyle: readSeasonalSnowStyle(payload.data.seasonal_snow_style),
        };
        setSaved(value);
        setDraft(value);
      } catch {
        if (!request.signal.aborted) setError("Could not load the seasonal theme. Reload to try again.");
      }
    }
    void load();
    return () => request.abort();
  }, []);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (disabled || unchanged || !saved) return;
    const changes: ThemePatch = {
      ...(eventChanged ? { seasonal_theme: draft.theme } : {}),
      ...(eventChanged || defaultChanged ? { seasonal_theme_default_on: draft.defaultOn } : {}),
      ...(snowChanged ? { seasonal_snow_style: draft.snowStyle } : {}),
    };
    setSaving(true);
    setError("");
    setMessage("");
    try {
      const response = await fetch("/api/admin/platform-config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(changes),
      });
      const payload = await response.json();
      if (!response.ok || !payload.success ||
        Object.entries(changes).some(([key, value]) => payload.data?.[key] !== value)) {
        throw new Error("Could not save the seasonal theme.");
      }
      setSaved(draft);
      setUnconfirmed({});
      setMessage("Seasonal theme saved.");
      window.dispatchEvent(new Event(seasonalThemeChanged));
    } catch {
      setUnconfirmed(changes);
      setError("Could not confirm the save. Select Save theme to apply your current choices.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <SettingsCard title="Seasonal themes" description="Offer Winter Holidays. Users can turn decorations on or off in Appearance settings.">
      <form aria-label="Seasonal themes" onSubmit={save} className="space-y-3">
        <label htmlFor="seasonal-event" className="block text-sm font-medium">Featured event</label>
        <Select id="seasonal-event" name="seasonal_theme" className="max-w-xs" value={draft.theme}
          disabled={disabled}
          onChange={event => {
            const theme = event.target.value;
            if (!isSeasonalTheme(theme)) return;
            setDraft(current => ({ ...current, theme, defaultOn: theme !== "off" && current.defaultOn }));
            setMessage("");
            setError("");
          }}>
          {Object.entries(seasonalThemes).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </Select>
        <label className="flex w-fit items-center gap-2 text-sm">
          <input
            name="seasonal_theme_default_on"
            type="checkbox"
            className="size-4 accent-primary"
            checked={draft.defaultOn}
            disabled={disabled || draft.theme === "off"}
            onChange={event => {
              setDraft({ ...draft, defaultOn: event.target.checked });
              setMessage("");
              setError("");
            }}
          />
          Turn on by default for users
        </label>
        {draft.theme === "holidays" && (
          <div className="space-y-1">
            <label htmlFor="seasonal-snow-style" className="block text-sm font-medium">Snow effect</label>
            <Select
              id="seasonal-snow-style"
              name="seasonal_snow_style"
              className="max-w-xs"
              value={draft.snowStyle}
              disabled={disabled}
              onChange={event => {
                const snowStyle = event.target.value;
                if (!isSeasonalSnowStyle(snowStyle)) return;
                setDraft(current => ({ ...current, snowStyle }));
                setMessage("");
                setError("");
              }}
            >
              {Object.entries(seasonalSnowStyles).map(([style, label]) => <option key={style} value={style}>{label}</option>)}
            </Select>
          </div>
        )}
        {!route?.startsWith("/") && <p className="text-sm text-muted-foreground">Seasonal decorations are disabled for this deployment.</p>}
        <Button type="submit" disabled={disabled || unchanged}>
          {saving ? "Saving…" : "Save theme"}
        </Button>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {message && <p role="status" className="text-sm text-muted-foreground">{message}</p>}
      </form>
    </SettingsCard>
  );
}
