"use client";

import { SeasonalSnow, SeasonalTheme } from "@/components/season/SeasonalTheme";
import { config } from "@/lib/config";
import { AppHeader } from "@/components/layout/AppHeader";
import { SetupWizardGate } from "@/components/admin/settings/SetupWizard";
import { ProductTourGate } from "@/components/onboarding/ProductTour";
import {
  ApplicationNavigationDrawer,
  ApplicationNavigationRail,
} from "@/components/layout/ApplicationNavigation";
import { ApplicationNavigationProvider } from "@/components/layout/ApplicationNavigationContext";
import { HeaderBreadcrumbSlotProvider } from "@/components/layout/HeaderBreadcrumbSlot";
import { PlatformHelper } from "@/components/platform/PlatformHelper";
import { useUserInit } from "@/hooks/use-user-init";
import { finishNavigationProgress } from "@/lib/navigation-progress";
import { usePathname } from "next/navigation";
import React from "react";

export function AppLayoutClient({
  children,
  initialNavigationCollapsed,
  platformHelperEnabled,
  platformHelperSubject,
}: {
  children: React.ReactNode;
  initialNavigationCollapsed: boolean;
  platformHelperEnabled?: boolean;
  platformHelperSubject?: string;
}): React.ReactElement {
  const pathname = usePathname();
  const appContent = React.useRef<HTMLDivElement>(null);
  const [liveHelper, setLiveHelper] = React.useState<{ subject: string; enabled: boolean; initial?: boolean }>();
  const helperEnabled = liveHelper?.subject === platformHelperSubject && liveHelper?.initial === platformHelperEnabled
    ? liveHelper?.enabled : platformHelperEnabled;

  // Initialize user in MongoDB on first login
  useUserInit();

  React.useEffect(() => {
    finishNavigationProgress();
  }, [pathname]);

  React.useEffect(() => {
    if (!platformHelperSubject) return;
    const controller = new AbortController();
    const refresh = async () => {
      if (document.visibilityState !== "visible") return;
      try {
        const response = await fetch("/api/platform/features", { cache: "no-store", signal: controller.signal });
        if (!response.ok) return;
        const { data } = await response.json();
        if (!controller.signal.aborted && typeof data?.helper_enabled === "boolean") {
          setLiveHelper({ subject: platformHelperSubject, enabled: data.helper_enabled, initial: platformHelperEnabled });
        }
      } catch {
        // The server supplies the initial preference when the status endpoint is unavailable.
      }
    };
    const onVisible = () => void refresh();
    document.addEventListener("visibilitychange", onVisible);
    const timer = window.setInterval(onVisible, 30_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [platformHelperEnabled, platformHelperSubject]);

  return (
    <ApplicationNavigationProvider
      initialCollapsed={initialNavigationCollapsed}
    >
      <HeaderBreadcrumbSlotProvider>
        <SeasonalTheme pathname={pathname} route={config.seasonalThemePath}>
          {/* Clip rather than hide overflow: iframe anchors/focus must never scroll Grid's chrome. */}
          <div className="app-shell-canvas isolate fixed inset-0 flex h-dvh overflow-clip bg-background noise-overlay">
            <ApplicationNavigationRail />
            <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-clip">
              <AppHeader />
              <div ref={appContent} className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-clip xl:flex-row">
                <SeasonalSnow />
                <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-clip">
                  {children}
                </div>
                <ProductTourGate />
              </div>
              {helperEnabled && <PlatformHelper key={platformHelperSubject} pathname={pathname} appContent={appContent} subject={platformHelperSubject} />}
              <SetupWizardGate helperEnabled={helperEnabled} />
            </div>
            <ApplicationNavigationDrawer />
          </div>
        </SeasonalTheme>
      </HeaderBreadcrumbSlotProvider>
    </ApplicationNavigationProvider>
  );
}
