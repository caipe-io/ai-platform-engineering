import { authOptions } from "@/lib/auth-config";
import { getEffectivePermissions } from "@/lib/rbac/keycloak-authz";
import type { PermissionsMap } from "@/lib/rbac/types";
import { getServerSession } from "next-auth";
import { NextResponse } from "next/server";

/**
 * GET /api/rbac/permissions
 *
 * Returns the calling user's effective permissions from Keycloak AuthZ.
 * Used by the `useRbacPermissions` hook to drive capability-based UI
 * rendering.
 *
 * Response: { permissions: { [resource]: [scope, ...] } }
 */
export async function GET() {
  const session = await getServerSession(authOptions);

  if (!session?.accessToken) {
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 401 }
    );
  }

  try {
    const permissions: PermissionsMap = await getEffectivePermissions(
      session.accessToken
    );

    return NextResponse.json({ permissions });
  } catch {
    return NextResponse.json(
      { error: "Failed to retrieve permissions" },
      { status: 503 }
    );
  }
}
