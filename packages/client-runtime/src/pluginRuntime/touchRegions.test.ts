import { describe, expect, it } from "@rstest/core";

import { flattenTouchRegions, MAX_TOUCH_REGIONS, touchRegionsFor } from "./touchRegions.ts";

const viewport = { width: 390, height: 700 };
const slot = (id: string, y: number, height = 40, pageKey = "page-1") => ({
  id,
  pageKey,
  rect: { x: 0, y, width: 390, height },
});

describe("touch regions", () => {
  it("takes touches only in the visible slots the host placed for the current page", () => {
    const regions = touchRegionsFor({
      slots: [
        slot("above", -60), // scrolled out above
        slot("partly-above", -20), // the visible part stays
        slot("visible", 100.4, 39.2),
        slot("old-page", 200, 40, "page-0"),
        slot("below", 720),
        slot("partly-below", 680),
      ],
      pageKey: "page-1",
      viewport,
      scrolling: false,
    });
    expect(regions).toEqual([
      { x: 0, y: 0, width: 390, height: 20 },
      // Rounded outward to whole points.
      { x: 0, y: 100, width: 390, height: 40 },
      { x: 0, y: 680, width: 390, height: 20 },
    ]);
    expect(flattenTouchRegions(regions)).toEqual([0, 0, 390, 20, 0, 100, 390, 40, 0, 680, 390, 20]);
  });

  it("takes no touches while the list scrolls, before a page loads, or for broken rects", () => {
    const slots = [slot("visible", 100)];
    expect(touchRegionsFor({ slots, pageKey: "page-1", viewport, scrolling: true })).toEqual([]);
    expect(touchRegionsFor({ slots, pageKey: null, viewport, scrolling: false })).toEqual([]);
    expect(
      touchRegionsFor({
        slots: [
          { id: "nan", pageKey: "page-1", rect: { x: 0, y: Number.NaN, width: 10, height: 10 } },
        ],
        pageKey: "page-1",
        viewport,
        scrolling: false,
      }),
    ).toEqual([]);
    expect(
      touchRegionsFor({
        slots,
        pageKey: "page-1",
        viewport: { width: Number.POSITIVE_INFINITY, height: 700 },
        scrolling: false,
      }),
    ).toEqual([]);
    expect(
      touchRegionsFor({
        slots: [slot("empty", 100, 0)],
        pageKey: "page-1",
        viewport,
        scrolling: false,
      }),
    ).toEqual([]);
  });

  it("bounds how many regions one web view tests", () => {
    const many = Array.from({ length: MAX_TOUCH_REGIONS + 10 }, (_, index) =>
      slot(`row-${index}`, index),
    );
    expect(
      touchRegionsFor({ slots: many, pageKey: "page-1", viewport, scrolling: false }),
    ).toHaveLength(MAX_TOUCH_REGIONS);
  });
});
