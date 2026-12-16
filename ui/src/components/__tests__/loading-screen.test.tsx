/**
 * Unit tests for LoadingScreen component
 *
 * Tests:
 * - Renders app name, tagline, logo from config
 * - Renders default/custom message
 * - Shows spinner
 * - Cancel button visibility and onCancel
 * - Powered by footer
 * - Environment badge
 */

import React from "react";
import { render, screen, fireEvent } from "@testing-library/react";

// ============================================================================
// Mocks — must be before imports
// ============================================================================

let mockConfig: Record<string, unknown> = {
  appName: "Test App",
  tagline: "Test tagline",
  logoUrl: "/logo.svg",
  logoStyle: "default" as const,
  showPoweredBy: false,
  envBadge: '',
};

jest.mock("@/lib/config", () => ({
  get config() {
    return new Proxy(
      {},
      {
        get(_, prop: string) {
          return mockConfig[prop];
        },
      }
    );
  },
  getLogoFilterClass: jest.fn(() => ""),
}));

// ============================================================================
// Imports — after mocks
// ============================================================================

import { LoadingScreen } from "../loading-screen";

// ============================================================================
// Tests
// ============================================================================

describe("LoadingScreen", () => {
  beforeEach(() => {
    mockConfig = {
      appName: "Test App",
      tagline: "Test tagline",
      logoUrl: "/logo.svg",
      logoStyle: "default",
      showPoweredBy: false,
      envBadge: '',
    };
  });

  it("shows configured branding and the default message without a retry action", () => {
    render(<LoadingScreen />);
    expect(screen.getByText("Test App")).toBeInTheDocument();
    expect(screen.getByText("Test tagline")).toBeInTheDocument();
    expect(screen.getByText("Loading...")).toBeInTheDocument();
    expect(screen.queryByText("Clear Session & Retry")).not.toBeInTheDocument();
  });

  it("renders logo image", () => {
    render(<LoadingScreen />);
    const img = screen.getByRole("img", { name: "Test App" });
    expect(img).toBeInTheDocument();
    expect(img).toHaveAttribute("src", "/logo.svg");
  });

  it("renders custom message", () => {
    render(<LoadingScreen message="Please wait..." />);
    expect(screen.getByText("Please wait...")).toBeInTheDocument();
  });

  it("shows spinner", () => {
    const { container } = render(<LoadingScreen />);
    // Spinner is a div with border animation
    const spinner = container.querySelector(".rounded-full.border-2");
    expect(spinner).toBeInTheDocument();
  });

  it("shows cancel button when showCancel=true", () => {
    render(<LoadingScreen showCancel onCancel={() => {}} />);
    expect(screen.getByText("Clear Session & Retry")).toBeInTheDocument();
  });

  it("calls onCancel when cancel button clicked", () => {
    const onCancel = jest.fn();
    render(<LoadingScreen showCancel onCancel={onCancel} />);
    fireEvent.click(screen.getByText("Clear Session & Retry"));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("shows powered by footer when showPoweredBy=true", () => {
    mockConfig = { ...mockConfig, showPoweredBy: true };
    render(<LoadingScreen />);
    expect(screen.getByText(/Powered by OSS/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "caipe.io" })).toBeInTheDocument();
  });

  it("hides powered by footer when showPoweredBy=false", () => {
    mockConfig = { ...mockConfig, showPoweredBy: false };
    render(<LoadingScreen />);
    expect(screen.queryByText(/Powered by OSS/)).not.toBeInTheDocument();
  });

  it("shows environment badge when envBadge is set", () => {
    mockConfig = { ...mockConfig, envBadge: 'Staging' };
    render(<LoadingScreen />);
    expect(screen.getByText("Staging")).toBeInTheDocument();
  });

  it("hides environment badge when envBadge is empty", () => {
    mockConfig = { ...mockConfig, envBadge: '' };
    render(<LoadingScreen />);
    expect(screen.queryByText("Preview")).not.toBeInTheDocument();
    expect(screen.queryByText("Dev")).not.toBeInTheDocument();
    expect(screen.queryByText("Prod")).not.toBeInTheDocument();
  });

  it("renders arbitrary envBadge labels (e.g. 'Prod')", () => {
    mockConfig = { ...mockConfig, envBadge: 'Prod' };
    render(<LoadingScreen />);
    expect(screen.getByText("Prod")).toBeInTheDocument();
  });

  it("renders 'Dev' badge label", () => {
    mockConfig = { ...mockConfig, envBadge: 'Dev' };
    render(<LoadingScreen />);
    expect(screen.getByText("Dev")).toBeInTheDocument();
  });

  it("renders 'Preview' badge label (backward compat)", () => {
    mockConfig = { ...mockConfig, envBadge: 'Preview' };
    render(<LoadingScreen />);
    expect(screen.getByText("Preview")).toBeInTheDocument();
  });

  it("centers content in standalone and flex layouts", () => {
    const { container } = render(<LoadingScreen />);
    const root = container.firstChild as HTMLElement;
    expect(root.className).toContain("flex-1");
    expect(root.className).toContain("w-full");
    expect(root.className).toContain("min-h-screen");
    expect(root.className).toContain("flex");
    expect(root.className).toContain("items-center");
    expect(root.className).toContain("justify-center");
  });
});
