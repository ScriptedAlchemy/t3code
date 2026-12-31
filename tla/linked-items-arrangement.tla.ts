// Plugins around the linked items panel can hide its rows and choose their order, and each may fail
// at any time. This checks how `Original` combines them, not the panel. The combining, hiding and
// ordering are the production functions. The two views, what each asks, their failures and the rows
// are modeled: a failed view's fallback renders `Original` without an arrangement.
import {
  orderStacks,
  withoutHidden,
} from "../packages/client-runtime/src/pluginRuntime/linkedItemsOrder.ts";
import {
  combineArrangements,
  type UiViewArrangement,
  viewOrFallback,
} from "../packages/plugin-api/src/uiViewArrangement.ts";

const VIEWS = ["outer", "inner"] as const;
type View = (typeof VIEWS)[number];
/** `bottom` and `top` are one stack. */
const ROWS = ["bottom", "top", "other"] as const;
type Row = (typeof ROWS)[number];

const chainOf = (row: Row) => (row === "other" ? "other" : "stack");
const idOf = (line: { id: Row }) => line.id;

let failed: Record<View, boolean> = { outer: false, inner: false };
let hides: Record<View, Row | "none"> = { outer: "none", inner: "none" };
let first: Record<View, Row | "none"> = { outer: "none", inner: "none" };

export function hide(view: View, row: Row | "none") {
  hides[view] = row;
}
export function putFirst(view: View, row: Row | "none") {
  first[view] = row;
}
export function fail(view: View) {
  failed[view] = true;
}

function asked(view: View): UiViewArrangement {
  const hidden = hides[view];
  const ordered = first[view];
  return {
    hiddenIds: hidden === "none" ? [] : [hidden],
    ...(ordered !== "none" && { orderedIds: [ordered] }),
  };
}

function shown(): ReadonlyArray<Row> {
  let arrangement: UiViewArrangement | null = null;
  for (const view of VIEWS) {
    const heard = viewOrFallback<UiViewArrangement | null>(failed[view], asked(view), null);
    if (heard !== null) arrangement = combineArrangements(arrangement, heard);
  }
  const lines = withoutHidden(
    ROWS.map((id) => ({ id, chainKey: chainOf(id) })),
    new Set(arrangement?.hiddenIds),
    idOf,
  );
  const orderedIds = arrangement?.orderedIds;
  return (orderedIds ? orderStacks(lines, orderedIds, idOf) : lines).map(idOf);
}

export const failedViewsChangeNothing = () =>
  !(failed.outer && failed.inner) || shown().join() === ROWS.join();
export const hiddenRowsStayHidden = () =>
  VIEWS.every((view) => failed[view] || !shown().some((row) => row === hides[view]));
export const stacksStayTogether = () => {
  const rows = shown();
  if (!rows.includes("bottom") || !rows.includes("top")) return true;
  return rows.indexOf("top") === rows.indexOf("bottom") + 1;
};
