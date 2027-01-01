// A thread's details screen draws its own rows inline, over the runtime page's placeholder, or not
// at all. Pages open, report, mount, change their views, fail and go away in any order, and a
// report from a page the screen has moved on from can still arrive. What host.ts holds per page
// load and what both apps keep and draw is threadDetailsRules.ts; the pages and timing are modeled.
import {
  applyOriginalReport,
  builtInDetailsLayout,
  forgetOriginalReport,
  mountOriginal,
  receiveOriginal,
  startOriginalLoad,
  type OriginalLoad,
  type OriginalPlacement,
  type OriginalReport,
} from "./threadDetailsRules.ts";

const LAST_PAGE = 2;
const key = (page: number) => (page === 0 ? null : `page-${page}`);

/** Pages opened so far, and the one the screen shows; 0 is none (no plugin view). */
let opened = 0;
let current = 0;
/** Per page, from index 1: whether its views replace the built-in view without placing it. */
let replaces = [false, false, false];
/** Per page: loaded and not failed. */
let live = [false, false, false];
/** Per page: what its host has heard this load. */
let loads: OriginalLoad[] = [startOriginalLoad(), startOriginalLoad(), startOriginalLoad()];
/** Per page: a report its host passed on that the screen has not applied yet. */
let outbox: Array<OriginalPlacement | null> = [null, null, null];
/** The screen's kept report. */
let kept: OriginalReport | null = null;
let staleReportApplied = false;

const placed = (page: number): OriginalPlacement =>
  replaces[page] ? { shown: false } : { shown: true, top: 12 };

/** The page's layout pass posts where the built-in view sits; its host passes it on once mounted. */
function report(page: number) {
  const received = receiveOriginal(loads[page]!, placed(page));
  loads = loads.map((load, index) => (index === page ? received.load : load));
  if (received.report)
    outbox = outbox.map((box, index) => (index === page ? received.report : box));
}

function open(replacing: boolean) {
  if (opened >= LAST_PAGE) return;
  opened += 1;
  current = opened;
  replaces = replaces.map((value, index) => (index === opened ? replacing : value));
  live = live.map((value, index) => (index === opened ? true : value));
}

export function openPageKeepingOriginal() {
  open(false);
}

export function openPageReplacingOriginal() {
  open(true);
}

/** The plugin is removed or no longer admitted: the screen shows no page. */
export function removePlugin() {
  current = 0;
}

function layout(page: number) {
  if (!live[page]) return;
  report(page);
}

/** The first render: a page that places the view reports from its layout pass, then mounts. */
function mount(page: number) {
  if (!live[page] || loads[page]!.mounted) return;
  if (!replaces[page]) report(page);
  const mounted = mountOriginal(loads[page]!);
  loads = loads.map((load, index) => (index === page ? mounted.load : load));
  outbox = outbox.map((box, index) => (index === page ? mounted.report : box));
}

/** A replacement is selected or cleared on a loaded page, which then places the view again. */
function toggle(page: number) {
  if (!live[page]) return;
  replaces = replaces.map((value, index) => (index === page ? !value : value));
  report(page);
}

/** The page fails, times out or loses its connection; the screen forgets what it said. */
function fail(page: number) {
  if (!live[page]) return;
  live = live.map((value, index) => (index === page ? false : value));
  outbox = outbox.map((box, index) => (index === page ? null : box));
  kept = forgetOriginalReport(kept, key(page)!);
}

/** The screen applies a report its host passed on, possibly after moving to another page. */
function deliver(page: number) {
  const placement = outbox[page];
  if (!placement) return;
  outbox = outbox.map((box, index) => (index === page ? null : box));
  const next = applyOriginalReport(kept, key(current), key(page)!, placement);
  if (page !== current && next !== kept) staleReportApplied = true;
  kept = next;
}

export const firstPageLays = () => layout(1);
export const firstPageMounts = () => mount(1);
export const firstPageToggles = () => toggle(1);
export const firstPageFails = () => fail(1);
export const firstPageDelivers = () => deliver(1);
export const secondPageLays = () => layout(2);
export const secondPageMounts = () => mount(2);
export const secondPageToggles = () => toggle(2);
export const secondPageFails = () => fail(2);
export const secondPageDelivers = () => deliver(2);

const drawn = () => builtInDetailsLayout(key(current), kept);

/** Rows are hidden only by the shown page, while it is loaded and has said it replaces them. */
export const rowsHideOnlyForTheShownPagesReplacement = () =>
  drawn().mode !== "hidden" ||
  (current !== 0 && live[current] === true && (replaces[current] || outbox[current] !== null));
/** Rows sit over a placeholder only while the shown page is loaded and mounted. */
export const rowsOverlayOnlyAMountedPage = () =>
  drawn().mode !== "over" || (current !== 0 && live[current] === true && loads[current]!.mounted);
export const staleReportsChangeNothing = () => !staleReportApplied;
