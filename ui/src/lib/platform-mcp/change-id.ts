export const PLATFORM_CHANGE_ID_PATTERN = "^chg_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$";

const changeIdPattern = new RegExp(PLATFORM_CHANGE_ID_PATTERN);

export function isPlatformChangeId(value: unknown): value is string {
  return typeof value === "string" && changeIdPattern.test(value);
}

export function platformReviewCommandId(message?: string): string | undefined {
  const id = /^review[ \t]+(\S+)$/i.exec(message?.trim() ?? "")?.[1];
  return isPlatformChangeId(id) ? id : undefined;
}
