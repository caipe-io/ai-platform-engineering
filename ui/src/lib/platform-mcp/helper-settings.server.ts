import { ApiError } from "@/lib/api-error";
import { getCollection } from "@/lib/mongodb";
import { PLATFORM_CONFIG_ID } from "@/lib/platform-default-agent";
import { platformMcpOrigin } from "@/lib/platform-mcp/config";

export const DEFAULT_PLATFORM_HELPER_RETENTION_DAYS = 90;

export function isPlatformHelperRetentionDays(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function normalizePlatformHelperRetentionDays(value: unknown): number {
  return isPlatformHelperRetentionDays(value) ? value : DEFAULT_PLATFORM_HELPER_RETENTION_DAYS;
}

export function platformHelperEnabled(value: unknown): boolean {
  return Boolean(platformMcpOrigin()) && (value === undefined || value === true);
}

export async function readPlatformHelperEnabled(): Promise<boolean> {
  if (!platformMcpOrigin()) return false;
  try {
    const settings = await getCollection<{ _id: string; platform_helper_enabled?: unknown }>("platform_config");
    const doc = await settings.findOne({ _id: PLATFORM_CONFIG_ID }, { projection: { platform_helper_enabled: 1 } });
    return platformHelperEnabled(doc?.platform_helper_enabled);
  } catch {
    throw new ApiError("The helper is temporarily unavailable.", 503);
  }
}

export async function getPlatformHelperRetentionDays(): Promise<number> {
  try {
    const settings = await getCollection<{ _id: string; platform_helper_retention_days?: unknown }>("platform_config");
    const doc = await settings.findOne({ _id: PLATFORM_CONFIG_ID }, {
      projection: { platform_helper_retention_days: 1 },
    });
    return normalizePlatformHelperRetentionDays(doc?.platform_helper_retention_days);
  } catch {
    throw new ApiError("The helper is temporarily unavailable.", 503);
  }
}
