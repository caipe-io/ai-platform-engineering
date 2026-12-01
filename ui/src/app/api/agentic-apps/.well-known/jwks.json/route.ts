import { isAgenticAppsEnabled } from "@/lib/agentic-apps/config";
import { getAgenticAppTokenJwks } from "@/lib/agentic-apps/tokens";

export async function GET(): Promise<Response> {
  try {
    const jwks = isAgenticAppsEnabled() ? await getAgenticAppTokenJwks() : null;
    if (jwks) {
      return Response.json(jwks, {
        headers: { "Cache-Control": "public, max-age=60, must-revalidate" },
      });
    }
    return Response.json({ error: "not_found" }, {
      status: 404, headers: { "Cache-Control": "no-store" },
    });
  } catch {
    console.error("[AgenticApps] Cannot load signing public keys");
    return Response.json({ error: "jwks_unavailable" }, {
      status: 503, headers: { "Cache-Control": "no-store" },
    });
  }
}
