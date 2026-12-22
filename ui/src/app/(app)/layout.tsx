import {
  APPLICATION_NAVIGATION_COLLAPSED_COOKIE,
  isWorkspaceRailCollapsed,
} from "@/lib/workspace-rail";
import { authOptions } from "@/lib/auth-config";
import { AUTH_RETURN_TO_HEADER, buildLoginUrl } from "@/lib/auth/callback-url";
import { getConfig } from "@/lib/config";
import { recordAppVisit } from "@/lib/app-usage";
import { readPlatformHelperEnabled } from "@/lib/platform-mcp/helper-settings.server";
import { cookies, headers } from "next/headers";
import { getServerSession } from "next-auth";
import { redirect } from "next/navigation";
import { after } from "next/server";
import React from "react";
import { AppLayoutClient } from "./layout-client";

export default async function AppLayout({
  children,
}: {
  children: React.ReactNode;
}): Promise<React.ReactElement> {
  const applicationSession = await requireApplicationSession();
  if (applicationSession.status === "unavailable") {
    return <main role="alert" className="p-6 text-center">
      <p>Sign-in services are temporarily unavailable. Your session has not been cleared.</p>
      <a className="underline" href="">Retry</a>
    </main>;
  }
  if (applicationSession.status === "authenticated" && process.env.APP_USAGE_ENABLED === "true") {
    const occurredAt = new Date();
    const subject = applicationSession.subject;
    after(async () => {
      try {
        await recordAppVisit(occurredAt, subject);
      } catch {
        // Analytics is best effort and never blocks admission or rendering.
        console.warn("[app-usage] Aggregate counter unavailable");
      }
    });
  }

  const cookieStore = await cookies();
  const initialNavigationCollapsed = isWorkspaceRailCollapsed(
    cookieStore.get(APPLICATION_NAVIGATION_COLLAPSED_COOKIE)?.value,
  );
  const helperEnabled = applicationSession.status === "authenticated" &&
    await readPlatformHelperEnabled().catch(() => false);

  return (
    <AppLayoutClient
      initialNavigationCollapsed={initialNavigationCollapsed}
      platformHelperEnabled={helperEnabled}
      platformHelperSubject={applicationSession.status === "authenticated" ? applicationSession.subject : undefined}
    >
      {children}
    </AppLayoutClient>
  );
}

/**
 * Enforce authentication once for every route below the `(app)` segment.
 *
 * Individual pages and APIs still keep their finer-grained authorization
 * checks, but a page must never become reachable merely because a new route
 * forgot to add its own client-side AuthGuard. The non-production exception
 * preserves the deliberately opt-in local anonymous development provider;
 * production always fails closed, even if SSO_ENABLED is accidentally false.
 */
type ApplicationSession =
  | { status: "authenticated"; subject?: string }
  | { status: "anonymous" }
  | { status: "unavailable" };

async function requireApplicationSession(): Promise<ApplicationSession> {
  const authRequired = process.env.NODE_ENV === "production" || getConfig("ssoEnabled");
  if (!authRequired) return { status: "anonymous" };

  const session = await getServerSession(authOptions);
  if (session?.error === 'SessionUnavailable') return { status: "unavailable" };
  if (!session || session.error || !session.user?.email) {
    redirect(buildLoginUrl((await headers()).get(AUTH_RETURN_TO_HEADER)));
  }
  if (session.isAuthorized === false) {
    redirect("/unauthorized");
  }
  return { status: "authenticated", subject: session.sub };
}
