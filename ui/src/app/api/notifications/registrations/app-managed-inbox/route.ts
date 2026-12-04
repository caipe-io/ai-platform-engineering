import { withErrorHandler } from "@/lib/api-middleware";
import { registerNotificationCatalogue } from "@/lib/notifications/app-registration.server";

/** Register only when the operator opted this publisher into app-managed delivery. */
export const POST = withErrorHandler(request => registerNotificationCatalogue(request, true));
