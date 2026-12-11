import { render,screen } from "@testing-library/react";
import type { ReactNode } from "react";

import { AppLayoutClient } from "../layout-client";

jest.mock("next/navigation", () => ({
  usePathname: () => "/knowledge-bases/collections",
}));

jest.mock("@/components/layout/AppHeader", () => ({
  AppHeader: () => <header data-testid="app-header" />,
}));

jest.mock("@/components/layout/ApplicationNavigation", () => ({
  ApplicationNavigationDrawer: () => <div data-testid="navigation-drawer" />,
  ApplicationNavigationRail: () => <aside data-testid="navigation-rail" />,
}));

jest.mock("@/components/layout/ApplicationNavigationContext", () => ({
  ApplicationNavigationProvider: ({
    children,
  }: {
    children: ReactNode;
  }) => <>{children}</>,
}));

jest.mock("@/components/admin/settings/SetupWizard", () => ({
  SetupWizardGate: () => null,
}));

jest.mock("@/components/platform/PlatformHelper", () => ({
  PlatformHelper: () => <button type="button">Helper</button>,
}));

jest.mock("@/components/onboarding/ProductTour", () => ({
  ProductTourGate: () => null,
}));

jest.mock("@/hooks/use-user-init", () => ({
  useUserInit: jest.fn(),
}));

jest.mock("@/lib/navigation-progress", () => ({
  finishNavigationProgress: jest.fn(),
}));

describe("AppLayoutClient", () => {
  it("remounts the private helper after an account switch", () => {
    const { rerender } = render(<AppLayoutClient initialNavigationCollapsed={false}
      platformHelperEnabled platformHelperSubject="first-user"><div /></AppLayoutClient>);
    const first = screen.getByRole("button", { name: "Helper" });
    rerender(<AppLayoutClient initialNavigationCollapsed={false}
      platformHelperEnabled platformHelperSubject="second-user"><div /></AppLayoutClient>);
    expect(screen.getByRole("button", { name: "Helper" })).not.toBe(first);
  });

  it("keeps page scrolling inside the viewport shell", () => {
    render(
      <AppLayoutClient initialNavigationCollapsed={false}>
        <div data-testid="page-content" />
      </AppLayoutClient>,
    );

    const viewportShell = screen.getByTestId("navigation-rail").parentElement;
    const contentColumn = screen.getByTestId("app-header").parentElement;

    expect(viewportShell).toHaveClass("fixed", "inset-0", "h-dvh", "overflow-clip");
    expect(contentColumn).toHaveClass("min-h-0", "overflow-clip");
  });
});
