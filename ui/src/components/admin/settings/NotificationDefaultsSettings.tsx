"use client";

import { useEffect, useState } from "react";

import { AutoSaveStatus } from "@/components/settings/shared/AutoSaveStatus";
import { NotificationSettingsSection } from "@/components/notifications/NotificationSettingsSection";
import { SettingsSwitch } from "@/components/settings/shared/SettingsSwitch";
import { useKeyedAutoSave } from "@/hooks/use-keyed-auto-save";
import { NOTIFICATION_EVENT_COPY } from "@/lib/notifications/copy";
import { NOTIFICATION_EVENT_TYPES, type NotificationEventType } from "@/lib/notifications/taxonomy";

type EventDefaults = Record<NotificationEventType, boolean>;

async function saveDefault(type: NotificationEventType, enabled: boolean): Promise<void> {
  const response = await fetch("/api/admin/platform-config", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ notification_defaults: { [type]: enabled } }),
  });
  const result = await response.json();
  if (!response.ok || !result.success) {
    throw new Error(result.error || "Could not save the notification default");
  }
}

export function NotificationDefaultsSettings({ readOnly = false }: { readOnly?: boolean }) {
  const [defaults, setDefaults] = useState<EventDefaults | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetch("/api/admin/platform-config");
        const result = await response.json();
        if (!response.ok || !result.success || !result.data?.notification_defaults) {
          throw new Error(result.error || "Could not load notification defaults");
        }
        if (!cancelled) setDefaults(result.data.notification_defaults);
      } catch (reason) {
        if (!cancelled) {
          setError(reason instanceof Error ? reason.message : "Could not load notification defaults");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const autoSave = useKeyedAutoSave<NotificationEventType, boolean>({
    persist: saveDefault,
    onSuccess: (type, enabled) => {
      setDefaults((current) => current && { ...current, [type]: enabled });
    },
  });

  return (
    <NotificationSettingsSection
      title="Platform notification defaults"
      description="Set the default for each platform event. Users can override these defaults in their notification settings."
    >
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {!defaults && !error && (
        <p role="status" className="text-sm text-muted-foreground">Loading notification defaults…</p>
      )}
      {defaults && (
        <div className="divide-y">
          {NOTIFICATION_EVENT_TYPES.map((type) => {
            const { label, description } = NOTIFICATION_EVENT_COPY[type];
            const state = autoSave.stateFor(type);
            return (
              <div key={type} className="flex min-h-11 items-center justify-between gap-3">
                <div>
                  <p className="text-sm font-medium">{label}</p>
                  <p className="text-xs text-muted-foreground">{description}</p>
                  <AutoSaveStatus state={state} onRetry={readOnly ? undefined : () => autoSave.retry(type)} />
                </div>
                <SettingsSwitch
                  checked={state.status === "saving" ? autoSave.pendingValueFor(type) ?? defaults[type] : defaults[type]}
                  disabled={readOnly}
                  label={label}
                  onCheckedChange={(enabled) => autoSave.enqueue(type, enabled)}
                />
              </div>
            );
          })}
        </div>
      )}
    </NotificationSettingsSection>
  );
}
