/** A rectangle in the runtime web view's own coordinates, in points. */
export interface TouchRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** A plugin slot the host placed on its page, which belongs to one page load. */
export interface TouchSlot {
  readonly id: string;
  readonly pageKey: string;
  readonly rect: TouchRect;
}

/** Bounds what one web view tests per touch; slots past it stay inert rather than growing the cost. */
export const MAX_TOUCH_REGIONS = 64;

const finite = (value: number) => Number.isFinite(value);

/**
 * Where a batched runtime web view takes touches: each visible slot the host placed for the
 * current page, clipped to the view and rounded outward to whole points. The page never names
 * regions. Nothing while the host scrolls, so touches reach the list until its rows settle, and
 * nothing for slots from an earlier page.
 */
export function touchRegionsFor(input: {
  readonly slots: ReadonlyArray<TouchSlot>;
  readonly pageKey: string | null;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly scrolling: boolean;
  readonly max?: number;
}): ReadonlyArray<TouchRect> {
  const { viewport } = input;
  if (input.scrolling || input.pageKey === null) return [];
  if (!finite(viewport.width) || !finite(viewport.height)) return [];
  const regions: TouchRect[] = [];
  for (const { pageKey, rect } of input.slots) {
    if (regions.length >= (input.max ?? MAX_TOUCH_REGIONS)) break;
    if (pageKey !== input.pageKey) continue;
    if (![rect.x, rect.y, rect.width, rect.height].every(finite)) continue;
    const left = Math.max(0, Math.floor(rect.x));
    const top = Math.max(0, Math.floor(rect.y));
    const right = Math.min(Math.ceil(viewport.width), Math.ceil(rect.x + rect.width));
    const bottom = Math.min(Math.ceil(viewport.height), Math.ceil(rect.y + rect.height));
    if (right <= left || bottom <= top) continue;
    regions.push({ x: left, y: top, width: right - left, height: bottom - top });
  }
  return regions;
}

/**
 * The regions as the native web views take them: x, y, width and height for each, in order. An
 * empty list takes no touches at all; a web view without regions takes every touch as before.
 */
export function flattenTouchRegions(regions: ReadonlyArray<TouchRect>): ReadonlyArray<number> {
  return regions.flatMap(({ x, y, width, height }) => [x, y, width, height]);
}
