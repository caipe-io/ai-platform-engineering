import type { getAuthFromBearerOrSession } from "@/lib/api-middleware";

type Session = Awaited<ReturnType<typeof getAuthFromBearerOrSession>>["session"];

export function isSlackConnector(session: Session): boolean {
  const client = process.env.KEYCLOAK_BOT_CLIENT_ID?.trim() || "caipe-slack-bot";
  return session.authMethod === "bearer" && session.isServiceAccount === true &&
    session.serviceAccountClientId === client;
}
