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
import { useUserInit } from "@/hooks/use-user-init";
import { finishNavigationProgress } from "@/lib/navigation-progress";
import { usePathname } from "next/navigation";
import React from "react";

export function AppLayoutClient({
  children,
  initialNavigationCollapsed,
}: {
  children: React.ReactNode;
  initialNavigationCollapsed: boolean;
}): React.ReactElement {
  const pathname = usePathname();

  // Initialize user in MongoDB on first login
  useUserInit();

  React.useEffect(() => {
    finishNavigationProgress();
  }, [pathname]);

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
              <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-clip xl:flex-row">
                <SeasonalSnow />
                <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-clip">
                  {children}
                </div>
                <ProductTourGate />
              </div>
              <SetupWizardGate />
            </div>
            <ApplicationNavigationDrawer />
          </div>
        </SeasonalTheme>
      </HeaderBreadcrumbSlotProvider>
    </ApplicationNavigationProvider>
  );
}
