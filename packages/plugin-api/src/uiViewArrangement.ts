// tla/linked-items-arrangement.tla.ts model-checks these functions, so this file imports nothing at
// runtime.

/**
 * How the built-in view shows the items it was given, by item id. Unknown ids are ignored, so an
 * arrangement can only hide or move rows. The host keeps related rows, such as a stack, together.
 */
export interface UiViewArrangement {
  readonly hiddenIds?: ReadonlyArray<string>;
  /** Replaces the view's own sort. Unmentioned rows follow in the view's order. */
  readonly orderedIds?: ReadonlyArray<string>;
  /** The view scrolls back to its start when this changes. */
  readonly revision?: string;
}

/** Hidden rows add up. Only the outermost view that orders rows decides their order. */
export function combineArrangements(
  outer: UiViewArrangement | null,
  inner: UiViewArrangement,
): UiViewArrangement {
  if (outer === null) return inner;
  const orderedIds = outer.orderedIds ?? inner.orderedIds;
  return {
    hiddenIds: [...(outer.hiddenIds ?? []), ...(inner.hiddenIds ?? [])],
    ...(orderedIds && { orderedIds }),
    revision: JSON.stringify([outer.revision, inner.revision]),
  };
}

/**
 * What stands where a view goes. A failed view is replaced by the fallback, so nothing the view
 * rendered, including what it asked of the rows, remains.
 */
export function viewOrFallback<T>(failed: boolean, view: T, fallback: T): T {
  return failed ? fallback : view;
}
