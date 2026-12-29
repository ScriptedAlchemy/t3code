// Plugins around the linked items panel can hide its rows and choose their order, and each may fail
// at any time. This checks how `Original` combines them, not the panel. Each switch is one rule in
// uiViews.ts; false is the gap it closes.

// ViewBoundary: a failed view falls back to the next one, which leaves out what it asked for.
const FAILURE_DROPS_ARRANGEMENT: boolean = true;
// ArrangedView: rows hidden by one view stay hidden, whatever the views inside it ask.
const HIDDEN_ROWS_ADD_UP: boolean = true;
// orderLines: a stack moves as one group.
const KEEPS_STACKS_TOGETHER: boolean = true;

const VIEWS = ["outer", "inner"] as const;
type View = (typeof VIEWS)[number];
/** `bottom` and `top` are one stack. */
const ROWS = ["bottom", "top", "other"] as const;
type Row = (typeof ROWS)[number];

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

const heard = () => VIEWS.filter((view) => !failed[view] || !FAILURE_DROPS_ARRANGEMENT);

function shown(): Row[] {
  const views = heard();
  const deciding = HIDDEN_ROWS_ADD_UP ? views : views.slice(-1);
  const order = views.map((view) => first[view]).find((row) => row !== "none");
  const rank = (row: Row) => {
    if (order === undefined) return 0;
    const same = KEEPS_STACKS_TOGETHER ? (row === "other") === (order === "other") : row === order;
    return same ? 0 : 1;
  };
  const visible = ROWS.filter((row) => !deciding.some((view) => hides[view] === row));
  return [...visible.filter((row) => rank(row) === 0), ...visible.filter((row) => rank(row) === 1)];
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
