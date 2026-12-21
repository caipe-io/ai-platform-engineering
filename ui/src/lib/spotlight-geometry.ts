export interface SpotlightBounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function spotlightBounds(rect: DOMRect): SpotlightBounds | null {
  if (rect.width <= 0 || rect.height <= 0) return null;
  const left = Math.max(4, rect.left - 5);
  const top = Math.max(4, rect.top - 5);
  const right = Math.min(window.innerWidth - 4, rect.right + 5);
  const bottom = Math.min(window.innerHeight - 4, rect.bottom + 5);
  if (right <= left || bottom <= top) return null;
  return { left, top, width: right - left, height: bottom - top };
}
