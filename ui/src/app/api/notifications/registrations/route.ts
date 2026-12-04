import { withErrorHandler } from "@/lib/api-middleware";
import { registerNotificationCatalogue } from "@/lib/notifications/app-registration.server";

export const POST = withErrorHandler(request => registerNotificationCatalogue(request));
