/** The client alias must be safe to paste as a single shell argument and JSON key. */
export function platformMcpName(appName: string): string {
  return appName
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 50)
    .replace(/-+$/, "") || "platform";
}
