/**
 * @jest-environment jsdom
 */

import { render,screen } from "@testing-library/react";

jest.mock("@/components/settings/sections/AppearanceSettings",() => ({ AppearanceSettings: () => <div>Appearance content</div> }));
jest.mock("@/components/settings/sections/ChatSettings",() => ({ ChatSettings: () => <div>Chat content</div> }));
jest.mock("@/components/settings/sections/NotificationsSettings",() => ({ NotificationsSettings: () => <div>Notifications content</div> }));
jest.mock("@/components/settings/sections/AccessSettings",() => ({ AccessSettings: () => <div>Access content</div> }));
jest.mock("@/components/settings/sections/DeveloperSettings",() => ({ DeveloperSettings: () => <div>Developer content</div> }));

import { PRODUCT_TOURS } from "@/lib/product-tour-catalog";
import { SettingsWorkspace } from "../SettingsWorkspace";
import { findSettingsRouteBySegment,PERSONAL_SETTINGS_ROUTES } from "../settings-routes";

describe("SettingsWorkspace",() => {
  it("renders the selected section without duplicating the global navigation",() => {
    render(<SettingsWorkspace activeRouteId="appearance" />);

    expect(screen.getByText("Appearance content")).toBeInTheDocument();
    expect(screen.getByRole("region",{ name: "Appearance settings" })).toBeInTheDocument();
    expect(screen.queryByRole("navigation",{ name: "Settings sections" })).not.toBeInTheDocument();
  });

  it("contains only personal settings",() => {
    render(<SettingsWorkspace activeRouteId="chat" />);

    expect(screen.getByText("Chat content")).toBeInTheDocument();
    expect(screen.queryByText("Appearance content")).not.toBeInTheDocument();
    expect(screen.queryByText("Defaults",{ exact: true })).not.toBeInTheDocument();
    expect(screen.queryByText("Announcements",{ exact: true })).not.toBeInTheDocument();
    expect(PERSONAL_SETTINGS_ROUTES.some((route) => route.id === "system-health")).toBe(false);
    expect(findSettingsRouteBySegment("system-health")).toBeUndefined();
  });

  it("combines developer tools with account access and removes the developer route",() => {
    render(<SettingsWorkspace activeRouteId="access" />);

    expect(screen.getByText("Access content")).toBeInTheDocument();
    expect(screen.getByRole("heading",{ level: 2,name: "Developer (Dangerous)" })).toBeInTheDocument();
    expect(screen.getByText("Developer content")).toBeInTheDocument();
    expect(findSettingsRouteBySegment("developer")).toBeUndefined();
    expect(PERSONAL_SETTINGS_ROUTES.some((route) => route.id === "developer")).toBe(false);
  });

  it("shows client setup and sign-in instructions in Connect settings", () => {
    const endpoint = "https://example.test/api/mcp";
    render(<SettingsWorkspace activeRouteId="connect" connectEndpoint={endpoint} />);

    expect(findSettingsRouteBySegment("connect")).toMatchObject({ href: "/settings/connect", label: "Connect" });
    expect(screen.getByRole("region", { name: "Connect settings" })).toBeInTheDocument();
    expect(screen.getByText(/codex mcp add caipe/)).toHaveTextContent("codex mcp login caipe");
    expect(screen.getByText(/claude mcp add --transport http/)).toHaveTextContent(endpoint);
    expect(screen.getByRole("button", { name: "Copy Codex commands" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy Claude Code commands" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "OpenCode" })).toBeInTheDocument();
    expect(screen.getByText("opencode.json")).toBeInTheDocument();
    expect(screen.getByText("opencode mcp auth caipe")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy OpenCode configuration" })).toBeInTheDocument();
    const openCodeConfig = screen.getByText(/opencode\.ai\/config\.json/);
    expect(JSON.parse(openCodeConfig.textContent ?? "")).toEqual({
      $schema: "https://opencode.ai/config.json",
      mcp: { servers: { caipe: { type: "remote", url: endpoint } } },
    });
    expect(screen.queryByText(/Open a new client session/)).not.toBeInTheDocument();
  });

  it("uses the deployment name and the same shell-safe alias for each client", () => {
    const client = window as Window & { __APP_CONFIG__?: { appName: string } };
    const original = client.__APP_CONFIG__;
    try {
      client.__APP_CONFIG__ = { appName: "Example App" };
      const endpoint = "https://example.test/api/mcp";
      const { container } = render(<SettingsWorkspace activeRouteId="connect" connectEndpoint={endpoint} />);
      expect(screen.getByText("Connect to Example App MCP")).toBeInTheDocument();
      expect(container).not.toHaveTextContent(/caipe/i);
      const tour = PRODUCT_TOURS["platform-mcp"];
      expect(tour.description).toContain("Example App");
      expect(tour.steps[0].description).toContain("Example App MCP");
      expect(tour.steps[1].title).toBe("Confirm your Example App account");
      expect(screen.getByText(/codex mcp add example-app/)).toHaveTextContent("codex mcp login example-app");
      expect(screen.getByText(/claude mcp add --transport http example-app/)).toHaveTextContent("claude mcp login example-app");
      expect(screen.getByText("opencode mcp auth example-app")).toBeInTheDocument();
      expect(JSON.parse(screen.getByText(/opencode\.ai\/config\.json/).textContent ?? "").mcp.servers)
        .toEqual({ "example-app": { type: "remote", url: endpoint } });
    } finally {
      client.__APP_CONFIG__ = original;
    }
  });

  it("offers no configuration when external OAuth is unavailable", () => {
    render(<SettingsWorkspace activeRouteId="connect" />);

    expect(screen.getByText("External client sign-in is unavailable on this deployment.")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "OpenCode" })).not.toBeInTheDocument();
  });

});
