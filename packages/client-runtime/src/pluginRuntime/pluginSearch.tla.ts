// A phone searches its plugins through a runtime page. Results carry the number of the query they
// answer, and a newer query may start while an older one still reads. A source may name another
// plugin's page. What the host keeps and the page cancels is searchRules.ts, which host.ts and the
// web page call; the sources, reads and queries are modeled.
import { acceptsSearchResults, ownPages, searchResultsOwner, startQuery } from "./searchRules.ts";

const LAST_QUERY = 2;
/** `a/b/c` is another plugin whose IDs start like `a/b`'s. */
const ADMITTED = [{ pluginId: "a/b" }, { pluginId: "a/b/c" }];

/** The last query the host sent, and the last one the page has heard. 0 is none yet. */
let sent = 0;
let heard = 0;
/** The query a read in flight belongs to; 0 when none is. */
let reading = 0;
/** The query a posted page of results answers; 0 when none is on its way. */
let posted = 0;
/** The query whose results the screen shows; 0 for none. Typing clears them. */
let shown = 0;
let supersededReadAnswered = false;
let foreignPosted = false;
let foreignShown = false;

export function hostSendsQuery() {
  if (sent >= LAST_QUERY) return;
  sent += 1;
  shown = 0;
}

export function pageHearsQuery() {
  if (heard === sent) return;
  startQuery(reading === 0 ? null : reading, () => {
    reading = 0;
  });
  heard = sent;
}

export function sourceReads() {
  if (heard === 0 || reading !== 0) return;
  reading = heard;
}

export function readAnswers() {
  if (reading === 0) return;
  if (reading !== heard) supersededReadAnswered = true;
  posted = reading;
  reading = 0;
}

/** `a/b`'s source names a page of `a/b/c`. */
export function sourceNamesAnotherPlugin() {
  if (heard !== 0) foreignPosted = true;
}

export function hostReceives() {
  if (posted !== 0) {
    if (acceptsSearchResults(sent, posted)) shown = posted;
    posted = 0;
  }
  if (foreignPosted) {
    const owner = searchResultsOwner(ADMITTED, "a/b/find");
    if (owner !== undefined && ownPages([{ pageId: "a/b/c/board" }], owner).length > 0)
      foreignShown = true;
    foreignPosted = false;
  }
}

export const screenShowsOnlyTheLastQuery = () => shown === 0 || shown === sent;
export const noSupersededReadAnswers = () => !supersededReadAnswered;
export const noResultOpensAnotherPluginsPage = () => !foreignShown;
