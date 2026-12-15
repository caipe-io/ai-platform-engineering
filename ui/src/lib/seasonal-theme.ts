export const seasonalThemes = {
  off: "Off",
  celebration: "Celebration",
  halloween: "Halloween",
  tropical: "Summer Holidays (Tropical)",
  holidays: "Winter Holidays",
} as const;

export type SeasonalThemeId = keyof typeof seasonalThemes;

export function isSeasonalTheme(value: unknown): value is SeasonalThemeId {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(seasonalThemes, value);
}

export function readSeasonalTheme(value: unknown): SeasonalThemeId {
  return isSeasonalTheme(value) ? value : "off";
}

export const seasonalThemeChanged = "caipe:seasonal-theme-changed";
