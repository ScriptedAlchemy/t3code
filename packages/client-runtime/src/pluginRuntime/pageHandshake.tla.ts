// A phone opens a plugin surface in a runtime page its server serves; either side may be older.
// The pages, the deadline, web view failures and reloads are modeled. How a load moves, when its
// deadline fails it and what a page posts for an unreadable mount are pageHandshake.ts, which
// host.ts and client.ts call.
import {
  nextPageLoad,
  type PageLoad,
  pageLoadTimesOut,
  pageMessageCounts,
  unreadableMessageReply,
} from "./pageHandshake.ts";

/** What the server serves at the runtime address. */
let page: "current" | "previousVersion" | "appFallback" = "current";
/** Whether the page can read the mount this phone sends. */
let mountReadable = true;
/** What this page load has posted so far. */
let saidReady = false;
let receivedMount = false;
/** Whether the page has nothing left it would post that mounts or fails the load. */
let pageDone = false;
let load: PageLoad = "waiting";
let view: "loading" | "mounted" | "failed" = "loading";
/** The deadline failed this load. */
let timedOut = false;
/** The web view itself reported this load failed, such as an HTTP error, so the view says why. */
let webViewFailed = false;
let reason: "none" | "incompatible" | "webView" = "none";
let reloads = 0;
/** The server and the phone are what they are before the page posts anything. */
let posted = false;

const post = (tag: string) => {
  // A page whose load the web view failed is gone.
  if (webViewFailed) return;
  posted = true;
  if (!pageMessageCounts(load)) return;
  load = nextPageLoad(load, tag);
  if (tag === "ready") view = "loading";
  if (tag === "mounted") view = "mounted";
  if (tag === "failed") view = "failed";
};

export function olderServer() {
  if (posted || page !== "current") return;
  page = "appFallback";
  pageDone = true;
}

export function olderPage() {
  if (posted || page !== "current") return;
  page = "previousVersion";
}

export function newerPhone() {
  if (posted || !mountReadable) return;
  mountReadable = false;
}

export function pageSaysReady() {
  if (page === "appFallback" || saidReady) return;
  saidReady = true;
  post("ready");
}

export function pagePostsSize() {
  if (page === "appFallback") return;
  post("size");
}

export function pageReceivesMount() {
  if (!saidReady || receivedMount) return;
  receivedMount = true;
  // An older page does not know the mount, so it never answers it.
  if (page === "previousVersion") {
    pageDone = true;
    return;
  }
  if (mountReadable) return;
  const reply = unreadableMessageReply("mount");
  pageDone = true;
  if (reply !== null) post(reply._tag);
}

/** A readable mount renders, however late. */
export function pageMounts() {
  if (!receivedMount || pageDone || !mountReadable || page !== "current") return;
  pageDone = true;
  post("mounted");
}

export function deadlinePasses() {
  if (!pageLoadTimesOut(load)) return;
  load = "timedOut";
  timedOut = true;
  view = "failed";
  reason = "incompatible";
}

/** The web view reports a load error or a crashed renderer: host.ts `fail`. */
export function webViewFails() {
  if (webViewFailed || !pageMessageCounts(load)) return;
  webViewFailed = true;
  pageDone = true;
  load = nextPageLoad(load, "failed");
  view = "failed";
  reason = "webView";
}

/** A mounted page reloads itself without the view, perhaps into an older page the server now has. */
export function pageReloadsItself(older: boolean) {
  if (reloads > 0 || view !== "mounted") return;
  reloads += 1;
  if (older) page = "previousVersion";
  saidReady = false;
  receivedMount = false;
  pageDone = false;
}

/** The view detaches the page and loads it again. */
export function viewReloads() {
  if (reloads > 0 || view === "loading") return;
  reloads += 1;
  saidReady = false;
  receivedMount = false;
  pageDone = page === "appFallback";
  load = "waiting";
  timedOut = false;
  webViewFailed = false;
  reason = "none";
  view = "loading";
}

/** Nothing can end the spinner: the page will post nothing that settles, and no deadline runs. */
export const spinnerAlwaysEnds = () => !(view === "loading" && pageDone && !pageLoadTimesOut(load));
/** A load the deadline failed stays failed, whatever it posts later. */
export const timedOutLoadStaysFailed = () => !timedOut || view === "failed";
/** A failure the web view reported keeps its reason; the deadline never replaces it. */
export const webViewFailureKeepsItsReason = () => !webViewFailed || reason === "webView";
/** A page that cannot read its mount fails the load at once, not only at the deadline. */
export const unreadableMountFailsAtOnce = () =>
  !(receivedMount && !mountReadable && page === "current" && view === "loading");
