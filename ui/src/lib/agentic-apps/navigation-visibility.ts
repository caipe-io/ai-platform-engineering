import { proxyAgenticAppRequest } from "@/lib/agentic-apps/proxy";
import { ownedAgenticAppNavigationSections } from "@/lib/agentic-apps/public-app";
import type { getAuthenticatedUser } from "@/lib/api-middleware";
import type { ConfiguredAgenticApp } from "@/types/agentic-app";

export async function resolveVisibleNavigationSections(
  request: Request,
  app: ConfiguredAgenticApp,
  auth: Awaited<ReturnType<typeof getAuthenticatedUser>>,
) {
  const sections = ownedAgenticAppNavigationSections(app);
  const permitted = await Promise.all(sections.map(async section => {
    const visibility = section.visibility;
    if (!visibility) return null;
    try {
      const url = new URL(visibility.path, request.url);
      const check = new Request(url, {
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(1500)]),
      });
      const response = await proxyAgenticAppRequest(check, {
        params: Promise.resolve({ appId: app.installation.appId, path: visibility.path.slice(1).split("/") }),
      }, auth);
      if (!response.ok) {
        await response.body?.cancel();
        return null;
      }
      const body = await response.json();
      return body && Object.hasOwn(body, visibility.field) && body[visibility.field] === true ? section : null;
    } catch {
      return null;
    }
  }));
  return new Set(permitted.filter(section => section !== null));
}
