import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";

type NavStatus = PreviewSessionSnapshot["navStatus"];

const navigationOf = (status: NavStatus) =>
  status._tag === "Loading" || status._tag === "Success" ? status.navigation : undefined;
const sameReport = (a: NavStatus, b: NavStatus) =>
  a._tag === b._tag &&
  (a._tag === "Idle" ? null : a.url) === (b._tag === "Idle" ? null : b.url) &&
  navigationOf(a)?.id === navigationOf(b)?.id &&
  navigationOf(a)?.shownId === navigationOf(b)?.shownId;
const withoutHash = (url: string) => url.split("#", 1)[0];

/**
 * Decides when a submitted address counts as visited in one browser tab. Hosts report page
 * status without naming the submission that caused it, so a visit starts at the first `Loading`
 * for its own address, and reports before that belong to an earlier navigation. From there the
 * host's navigation id decides; hosts that send none are judged by the addresses they report.
 */
export function createPreviewVisitTracker<Visit extends { readonly url: string }>() {
  let current: NavStatus | null = null;
  // Pages the tab can fall back to: the last settled one, and any that began loading since.
  // Null until a settled status is seen, because the page behind a first `Loading` is unknown.
  let pages: Set<string> | null = null;
  let pending: {
    visit: Visit;
    navigationId?: number | undefined;
    before: Set<string> | null;
    target: string | null;
  } | null = null;
  let started = false;

  const start = (url: string, navigationId: number | undefined) => {
    if (!pending) return;
    started = true;
    pending.navigationId = navigationId;
    pending.before = pages && new Set(pages);
    pending.target = url;
  };

  return {
    submit(visit: Visit) {
      pending = { visit, before: null, target: null };
      started = false;
      // A host does not repeat an unchanged `Loading`.
      if (current?._tag === "Loading" && withoutHash(current.url) === withoutHash(visit.url))
        start(current.url, navigationOf(current)?.id);
    },
    /** A new tab has no earlier page, so its first navigation is always the submitted one. */
    submitInNewTab(visit: Visit) {
      pending = { visit, before: new Set(), target: null };
      started = true;
    },
    cancel() {
      pending = null;
    },
    /** A stopped load can fall back to a page the redirect was also heading for. */
    stop() {
      if (pending) pending.target = null;
    },
    /** Returns the submitted visit once the host confirms that it loaded. */
    observe(status: NavStatus): Visit | null {
      const previous = current;
      current = status;
      if (previous && sameReport(previous, status)) return null;
      const navigation = navigationOf(status);
      if (status._tag === "Loading") {
        let shown: Visit | null = null;
        if (pending) {
          const { visit } = pending;
          if (started && navigation) pending.navigationId ??= navigation.id;
          if (started && (!navigation || navigation.id === pending.navigationId))
            pending.target = status.url;
          else if (started && navigation?.shownId === pending.navigationId) {
            // Its page was shown, then moved on before it finished loading.
            shown = visit;
            pending = null;
          } else if (withoutHash(status.url) === withoutHash(visit.url))
            start(status.url, navigation?.id);
          else if (started) pending = null;
        }
        pages?.add(status.url);
        return shown;
      }
      const settled = pending;
      if (started) pending = null;
      if (status._tag === "LoadFailed") return null;
      pages = new Set(status._tag === "Success" ? [status.url] : []);
      if (!settled || status._tag === "Idle") return null;
      const { visit, navigationId, before, target } = settled;
      if (started && navigation && navigationId !== undefined)
        return navigation.shownId === navigationId ? visit : null;
      if (status.url === visit.url) {
        pending = null;
        return visit;
      }
      // Without a `Loading` for it, an earlier page means the load was stopped or a download.
      return started && (status.url === target || before?.has(status.url) === false) ? visit : null;
    },
  };
}
