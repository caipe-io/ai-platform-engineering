import { NextRequest, NextResponse } from "next/server";

import { authenticateRequest } from "@/lib/da-proxy";
import { resolveHarnessNativeNamespace } from "@/lib/harness-native-state";

export async function POST(request: NextRequest): Promise<NextResponse> {
  if (!request.headers.get("Authorization")?.startsWith("Bearer ")) {
    return NextResponse.json({ error: "Bearer authentication required" }, { status: 401 });
  }
  const auth = await authenticateRequest(request);
  if (auth instanceof NextResponse) return auth;

  const input: unknown = await request.json().catch(() => null);
  if (!input || typeof input !== "object" || !("namespace" in input) || !("action" in input)) {
    return NextResponse.json({ error: "Invalid authorization request" }, { status: 400 });
  }
  const { namespace, action } = input;
  if (action !== "read" && action !== "write" && action !== "delete") {
    return NextResponse.json({ error: "Invalid file action" }, { status: 400 });
  }
  const resolved = await resolveHarnessNativeNamespace(JSON.stringify(namespace), auth, action);
  if (resolved instanceof NextResponse) return resolved;
  return NextResponse.json({ namespace: JSON.parse(resolved) });
}
