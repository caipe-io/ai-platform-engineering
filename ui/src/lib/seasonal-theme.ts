export const seasonalThemes = {
  off: "Off",
  holidays: "Winter Holidays",
} as const;

export type SeasonalThemeId = keyof typeof seasonalThemes;

export function isSeasonalTheme(value: unknown): value is SeasonalThemeId {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(seasonalThemes, value);
}

export function readSeasonalTheme(value: unknown): SeasonalThemeId {
  return isSeasonalTheme(value) ? value : "off";
}

export const seasonalSnowStyles = {
  snowflakes: "Snowflakes",
  light: "Light snow",
} as const;

export type SeasonalSnowStyle = keyof typeof seasonalSnowStyles;

export function isSeasonalSnowStyle(value: unknown): value is SeasonalSnowStyle {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(seasonalSnowStyles, value);
}

export function readSeasonalSnowStyle(value: unknown): SeasonalSnowStyle {
  return isSeasonalSnowStyle(value) ? value : "snowflakes";
}

export const seasonalThemeChanged = "caipe:seasonal-theme-changed";
