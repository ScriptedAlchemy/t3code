/**
 * Whether a thread's details screen draws its own rows, and where: over the runtime page's
 * placeholder for the built-in view, or not at all once a replacement leaves it out. host.ts
 * tracks each page load; each app keeps the current page's report. Modeled in threadDetails.tla.ts.
 */

/** Where the current page places the built-in view, in its own CSS pixels from its top. */
export type OriginalPlacement =
  | { readonly shown: false }
  | { readonly shown: true; readonly top: number };

/** What one page load has said about the built-in view so far. */
export interface OriginalLoad {
  readonly mounted: boolean;
  readonly placement: OriginalPlacement;
}

/** A page load starts saying nothing: until it mounts, it has not placed the built-in view. */
export const startOriginalLoad = (): OriginalLoad => ({
  mounted: false,
  placement: { shown: false },
});

/**
 * A page's word on the built-in view. The page reports before it mounts, so the host holds that
 * report and passes on only reports made once the page is mounted.
 */
export function receiveOriginal(
  load: OriginalLoad,
  placement: OriginalPlacement,
): { readonly load: OriginalLoad; readonly report: OriginalPlacement | null } {
  const next = { ...load, placement };
  return { load: next, report: load.mounted ? placement : null };
}

/** The page mounted: whatever it last said, including nothing, now applies. */
export function mountOriginal(load: OriginalLoad): {
  readonly load: OriginalLoad;
  readonly report: OriginalPlacement;
} {
  return { load: { ...load, mounted: true }, report: load.placement };
}

/** The screen's copy of one page's latest report, keyed by the page it came from. */
export interface OriginalReport {
  readonly page: string;
  readonly placement: OriginalPlacement;
}

/**
 * Applies a report from `page` when the screen now shows `current`. A report from any other page,
 * such as one still settling after the screen moved on, is stale and changes nothing.
 */
export function applyOriginalReport(
  kept: OriginalReport | null,
  current: string | null,
  page: string,
  placement: OriginalPlacement,
): OriginalReport | null {
  if (page !== current) return kept;
  return { page, placement };
}

/**
 * How the screen draws its built-in rows. `inline` above the plugin strip until the current page
 * places them, `over` the page's placeholder once it does, `hidden` once it leaves them out. No
 * page, a page that failed or left, or a report from another page all leave the rows inline.
 */
export function builtInDetailsLayout(
  current: string | null,
  kept: OriginalReport | null,
):
  | { readonly mode: "inline" }
  | { readonly mode: "hidden" }
  | { readonly mode: "over"; readonly top: number } {
  if (current === null || kept === null || kept.page !== current) return { mode: "inline" };
  return kept.placement.shown ? { mode: "over", top: kept.placement.top } : { mode: "hidden" };
}

/**
 * `page` failed or lost its connection, so what it said no longer applies and the rows return
 * inline. A newer page's report stays.
 */
export function forgetOriginalReport(
  kept: OriginalReport | null,
  page: string,
): OriginalReport | null {
  return kept?.page === page ? null : kept;
}
