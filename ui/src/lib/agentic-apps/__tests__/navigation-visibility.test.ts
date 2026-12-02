/** @jest-environment node */

import manifest from "../../../../examples/agentic-apps/shared/manifest.json";
import { resolveVisibleNavigationSections } from "../navigation-visibility";
import { proxyAgenticAppRequest } from "../proxy";
import { buildPublicAgenticApp } from "../public-app";
import type { ConfiguredAgenticApp } from "@/types/agentic-app";
import type { getAuthenticatedUser } from "@/lib/api-middleware";

jest.mock("../proxy", () => ({ proxyAgenticAppRequest: jest.fn() }));

const general = { label: "Overview", href: "/example" };
const settings = { label: "Settings", href: "/example/settings" };
const visibility = { path: "/api/example/access", field: "canManage" };
const app = {
  manifest,
  installation: {
    appId: manifest.id,
    installed: true,
    enabled: true,
    selectedUiProfile: "hosted",
    hostRouteClaims: ["/example"],
    navigationOverrides: { sections: [general, { ...settings, visibility }, { label: "Outside", href: "/other", visibility }] },
  },
} as ConfiguredAgenticApp;
const request = new Request("https://host.example/api/agentic-apps?surface=navigation");
const auth = { user: { id: "viewer" } } as Awaited<ReturnType<typeof getAuthenticatedUser>>;
const proxy = jest.mocked(proxyAgenticAppRequest);

beforeEach(() => proxy.mockReset());

it("includes an app-authorized link and keeps visibility configuration private", async () => {
  proxy.mockResolvedValue(Response.json({ canManage: true }));
  const visible = await resolveVisibleNavigationSections(request, app, auth);
  expect(buildPublicAgenticApp(app, true, visible).navigation?.sections).toEqual([general, settings]);
  expect(proxy).toHaveBeenCalledTimes(1);
  const [check, context, caller] = proxy.mock.calls[0];
  expect(check.method).toBe("GET");
  expect(new URL(check.url).search).toBe("");
  expect(await context.params).toEqual({ appId: manifest.id, path: ["api", "example", "access"] });
  expect(caller).toBe(auth);
});

it.each([
  ["denied", () => Response.json({ canManage: false })],
  ["non-boolean", () => Response.json({ canManage: "true" })],
  ["unavailable", () => Response.json({ canManage: true }, { status: 503 })],
  ["invalid JSON", () => new Response("not JSON")],
] as const)("hides the gated link when the check is %s", async (_label, response) => {
  proxy.mockResolvedValue(response());
  const visible = await resolveVisibleNavigationSections(request, app, auth);
  expect(buildPublicAgenticApp(app, true, visible).navigation?.sections).toEqual([general]);
  expect(buildPublicAgenticApp(app, true).navigation?.sections).toEqual([general]);
});
