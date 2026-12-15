"use client";

import { useEffect, useState } from "react";
import { SettingsCard } from "@/components/settings/shared/SettingsCard";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { getConfig } from "@/lib/config";
import { isSeasonalTheme, readSeasonalTheme, seasonalThemeChanged, seasonalThemes, type SeasonalThemeId } from "@/lib/seasonal-theme";

export function SeasonalThemeSettings({ readOnly = false }: { readOnly?: boolean }) {
  const [saved, setSaved] = useState<SeasonalThemeId | null>(null);
  const [draft, setDraft] = useState<SeasonalThemeId>("off");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const route = getConfig("seasonalThemePath")?.trim();

  useEffect(() => {
    const request = new AbortController();
    async function load() {
      try {
        const response = await fetch("/api/admin/platform-config", { cache: "no-store", signal: request.signal });
        const payload = await response.json();
        if (!response.ok || !payload.success) throw new Error("Could not load the seasonal theme.");
        if (request.signal.aborted) return;
        const value = readSeasonalTheme(payload.data.seasonal_theme);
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
    if (readOnly || saved === null || saving || saved === draft) return;
    setSaving(true);
    setError("");
    setMessage("");
    try {
      const response = await fetch("/api/admin/platform-config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ seasonal_theme: draft }),
      });
      const payload = await response.json();
      if (!response.ok || !payload.success || payload.data?.seasonal_theme !== draft) {
        throw new Error("Could not save the seasonal theme.");
      }
      setSaved(draft);
      setMessage("Seasonal theme saved.");
      window.dispatchEvent(new Event(seasonalThemeChanged));
    } catch {
      setError("Could not save the seasonal theme. Try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <SettingsCard title="Seasonal themes" description="Choose an event to offer in the top-right corner. Each person decides whether to turn on decorations.">
      <form aria-label="Seasonal themes" onSubmit={save} className="space-y-3">
        <label htmlFor="seasonal-event" className="block text-sm font-medium">Featured event</label>
        <Select id="seasonal-event" name="seasonal_theme" className="max-w-xs" value={draft}
          disabled={readOnly || saved === null || saving}
          onChange={event => {
            if (isSeasonalTheme(event.target.value)) setDraft(event.target.value);
            setMessage("");
            setError("");
          }}>
          {Object.entries(seasonalThemes).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </Select>
        {!route?.startsWith("/") && <p className="text-sm text-muted-foreground">This deployment hides the seasonal switch on all routes.</p>}
        <Button type="submit" disabled={readOnly || saved === null || saved === draft || saving}>
          {saving ? "Saving…" : "Save theme"}
        </Button>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {message && <p role="status" className="text-sm text-muted-foreground">{message}</p>}
      </form>
    </SettingsCard>
  );
}
