"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

import { AutoSaveStatus } from "@/components/settings/shared/AutoSaveStatus";
import { SettingsCard } from "@/components/settings/shared/SettingsCard";
import { SettingsSwitch } from "@/components/settings/shared/SettingsSwitch";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { AutoSaveState } from "@/hooks/use-keyed-auto-save";
import { getConfig } from "@/lib/config";

const CONFIG_URL = "/api/admin/platform-config";

interface HelperSettings {
  platform_helper_available: boolean;
  platform_helper_enabled: boolean;
  platform_helper_retention_days: number;
  platform_mcp_external_available: boolean;
}

export function PlatformHelperSettings({ readOnly = false }: { readOnly?: boolean }) {
  const router = useRouter();
  const helperName = `${getConfig("appName")} helper`;
  const switchLabel = `Show the ${helperName}`;
  const [settings, setSettings] = useState<HelperSettings>();
  const [retentionDays, setRetentionDays] = useState("");
  const [retentionToConfirm, setRetentionToConfirm] = useState<number>();
  const [loadError, setLoadError] = useState<string>();
  const [saveState, setSaveState] = useState<AutoSaveState>({ status: "idle" });
  const disabled = readOnly || !settings?.platform_helper_available || saveState.status === "saving";
  const days = Number(retentionDays);
  const canSaveRetention = !disabled && Number.isSafeInteger(days) && days > 0 && days !== settings?.platform_helper_retention_days;

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(`${CONFIG_URL}?refresh=true`, { signal: controller.signal, cache: "no-store" });
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error();
        if (!controller.signal.aborted) {
          setSettings(result.data);
          setRetentionDays(String(result.data.platform_helper_retention_days));
        }
      } catch {
        if (!controller.signal.aborted) setLoadError("Could not load helper settings.");
      }
    })();
    return () => controller.abort();
  }, []);

  async function update(changes: Partial<Pick<HelperSettings, "platform_helper_enabled" | "platform_helper_retention_days">>) {
    if (disabled) return;
    setSaveState({ status: "saving" });
    try {
      const response = await fetch(CONFIG_URL, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(changes),
      });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.error || "Could not save helper settings.");
      setSettings(current => current && { ...current, ...result.data });
      if (changes.platform_helper_retention_days !== undefined) {
        setRetentionDays(String(result.data.platform_helper_retention_days));
      }
      setSaveState({ status: "saved" });
      if (changes.platform_helper_enabled !== undefined) router.refresh();
    } catch (error) {
      setSaveState({
        status: "error",
        error: error instanceof Error ? error.message : "Could not save helper settings.",
      });
    }
  }

  return (
    <SettingsCard title={helperName} description="Control the floating helper for everyone in this deployment.">
      <div id="platform-helper" className="space-y-3">
        <div className="flex items-center justify-between gap-4">
          <div>
            <p className="font-medium">{switchLabel}</p>
            {loadError && <p role="alert" className="text-sm text-destructive">{loadError}</p>}
            {!loadError && !settings && <p role="status" className="text-sm text-muted-foreground">Loading helper settings…</p>}
            {settings?.platform_helper_available === false && (
              <p className="text-sm text-muted-foreground">Requires Platform MCP to be enabled in the deployment configuration.</p>
            )}
          </div>
          <SettingsSwitch
            data-tour="platform-helper-toggle"
            label={switchLabel}
            checked={settings?.platform_helper_enabled === true}
            disabled={disabled}
            onCheckedChange={(enabled) => void update({ platform_helper_enabled: enabled })}
          />
        </div>
        {settings && (
          <form className="space-y-2 border-t pt-3" onSubmit={event => {
            event.preventDefault();
            if (!canSaveRetention) return;
            if (days < settings.platform_helper_retention_days) setRetentionToConfirm(days);
            else void update({ platform_helper_retention_days: days });
          }}>
            <label className="text-sm font-medium" htmlFor="platform-helper-retention-days">Helper chat expiry (days)</label>
            <p id="platform-helper-retention-description" className="text-sm text-muted-foreground">
              Move Helper chats to Trash after this many days of inactivity.
            </p>
            <div className="flex items-center gap-2">
              <Input
                id="platform-helper-retention-days"
                aria-describedby="platform-helper-retention-description"
                type="number"
                min={1}
                step={1}
                max={Number.MAX_SAFE_INTEGER}
                required
                className="w-28"
                disabled={disabled}
                value={retentionDays}
                onChange={event => {
                  setRetentionDays(event.target.value);
                  setSaveState({ status: "idle" });
                }}
              />
              <Button type="submit" size="sm" variant="outline" disabled={!canSaveRetention}>Save</Button>
            </div>
          </form>
        )}
        <Dialog open={retentionToConfirm !== undefined} onOpenChange={open => {
          if (!open) setRetentionToConfirm(undefined);
        }}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Shorten Helper chat expiry?</DialogTitle>
              <DialogDescription>
                This applies to everyone. Helper chats inactive for {retentionToConfirm} {retentionToConfirm === 1 ? "day" : "days"} or longer will move to Trash.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setRetentionToConfirm(undefined)}>Cancel</Button>
              <Button type="button" disabled={disabled} onClick={() => {
                if (retentionToConfirm === undefined) return;
                setRetentionToConfirm(undefined);
                void update({ platform_helper_retention_days: retentionToConfirm });
              }}>Confirm shorter expiry</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        <AutoSaveStatus state={saveState} />
        {settings?.platform_mcp_external_available ? (
          <p className="border-t pt-3 text-sm text-muted-foreground">
            External clients sign in separately using OAuth.{" "}
            <Link className="font-medium text-primary underline underline-offset-4" href="/settings/connect">Open client setup</Link>
          </p>
        ) : settings ? (
          <p className="border-t pt-3 text-sm text-muted-foreground">External MCP client sign-in is enabled separately in the deployment configuration.</p>
        ) : null}
      </div>
    </SettingsCard>
  );
}
