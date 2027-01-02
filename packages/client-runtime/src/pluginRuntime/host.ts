import type { ActivitySnapshot } from "@t3tools/plugin-api/activity";
import {
  mountOriginal,
  receiveOriginal,
  startOriginalLoad,
  type OriginalPlacement,
} from "./threadDetailsRules.ts";
import * as Schema from "effect/Schema";

import { filePreviewQuoteRange, type FilePreviewQuoteRange } from "./filePreviewQuote.ts";
import {
  codeViewOffers,
  olderPageCodeView,
  retriesAsOlderPage,
  sameCodeViewReview,
} from "./codeViewRules.ts";
import { takesCommandResult } from "./commandRules.ts";
import { takesContextAnswer } from "./contextRules.ts";
import { mayCallFeature } from "./featureBridgeRules.ts";
import { type IntentAnswer, takesIntentAnswer } from "./intentRules.ts";
import type {
  ComposerContextAnswer,
  DraftsResult,
  DraftsRewind,
  DraftsRewindResult,
  DraftsTick,
} from "./protocol.ts";
import {
  type BrowserViewData,
  isPluginRuntimeFeatureMethod,
  isPluginRuntimeFeedMethod,
  type PluginRuntimeFeedMethod,
  type HostViewData,
  decodePluginRuntimeOutbound,
  type PluginRuntimeArrangement,
  type PluginRuntimeComposerMethod,
  type PluginRuntimeInbound,
  type PluginRuntimeMethod,
  PluginRuntimeMethods,
  type PluginRuntimeMount,
  type PluginRuntimeParams,
  type PullRequestCodeViewData,
  type SettingsPageMount,
  type SettingsSectionBody,
  type ComposerSurfaceMount,
  type PluginRowSizes,
  type PluginRowsLayout,
  type SidebarCollectionRuntimeInput,
  type SidebarCollectionRuntimeResult,
  type SearchResults,
  type ScreenViewState,
} from "./protocol.ts";
import { acceptsSearchResults, ownPages, searchResultsOwner } from "./searchRules.ts";
import { opensOwnPluginPage, settingsPageMayWrite } from "./settingsPageRules.ts";
import { sectionOffers } from "./settingsSectionRules.ts";
import { capabilityAdmission } from "./capabilities.ts";
import { admitRequest, EMPTY_LEDGER, settleRequest, startPage } from "./requestLedger.ts";
import { runtimePageAddress, runtimePageStatus } from "./pageKeepRules.ts";
import type { ViewPreferenceSnapshot } from "./viewPreferences.ts";
import {
  keepsPage,
  ownsRequest,
  type ViewAsker,
  withThreadActivity,
} from "./screenViewBridgeRules.ts";
import { bridgedActivity } from "./workspacePanelProtocol.ts";
import {
  nextPageLoad,
  type PageLoad,
  pageLoadTimesOut,
  pageMessageCounts,
  PLUGIN_RUNTIME_READY_DEADLINE_MS,
} from "./pageHandshake.ts";

/** How long a started page load may take to mount or fail. */
export { PLUGIN_RUNTIME_READY_DEADLINE_MS };
export { runtimePageAddress };

/**
 * What a client does for each method its surface may call. The bridge has already checked surface
 * and scope, and answers `unavailable` for a method the client does not handle.
 */
export type PluginRuntimeHandlers = {
  readonly [M in Exclude<PluginRuntimeMethod, PluginRuntimeFeedMethod>]?: (
    params: PluginRuntimeParams<M>,
    signal: AbortSignal,
  ) => Promise<unknown>;
} & {
  /** `feed` resolves once the page has applied the frame, or at once when the request ended. */
  readonly [M in PluginRuntimeFeedMethod]?: (
    params: PluginRuntimeParams<M>,
    signal: AbortSignal,
    feed: (update: unknown) => Promise<void>,
  ) => Promise<unknown>;
};

/** Bounds one feed frame inside the page's message limit, with room for JSON escaping. */
const MAX_FEED_FRAME_CHARS = 1_500_000;

/** Edits to the composer a command mount names; each answers whether the composer took it. */
export type PluginRuntimeComposerHandlers = {
  readonly [M in PluginRuntimeComposerMethod]: (
    params: PluginRuntimeParams<M>,
  ) => boolean | Promise<boolean>;
};

export type PluginRuntimeCommandResult = "completed" | "unavailable" | "changed" | "failed";

export type PluginRuntimeHostState =
  | { readonly status: "loading" }
  | { readonly status: "mounted" }
  | {
      readonly status: "failed";
      readonly reason: "unavailable" | "incompatible" | "load-failed" | "crashed";
    };

/** Why a page draws nothing. `offline`: this client has no connection to load it from. */
export type PluginRuntimeFailure =
  | Extract<PluginRuntimeHostState, { readonly status: "failed" }>["reason"]
  | "offline";

/** Bounds the work one page can hold open on the host at once. */
const MAX_IN_FLIGHT = 32;

const decoders = Object.fromEntries(
  Object.entries(PluginRuntimeMethods).map(([method, { params }]) => [
    method,
    Schema.decodeUnknownSync(params as Schema.Codec<unknown>, { onExcessProperty: "error" }),
  ]),
) as { readonly [M in PluginRuntimeMethod]: (input: unknown) => PluginRuntimeParams<M> };

/**
 * One mounted runtime page. Feed it every message the page posts; it answers through `send`.
 * Requests are refused unless the mounted surface may make them, and `dispose` cancels all work.
 */
export function createPluginRuntimeHost(input: {
  readonly mount: PluginRuntimeMount;
  readonly theme: "light" | "dark";
  readonly locale: string;
  /** Read per request, so answers use the client's latest data. */
  readonly handlers: () => PluginRuntimeHandlers;
  readonly send: (message: PluginRuntimeInbound) => void;
  readonly onState: (state: PluginRuntimeHostState) => void;
  /** A view mount's arrangement of the host's rows, or null when no plugin arranges them. */
  readonly onArrangement?: (arrangement: PluginRuntimeArrangement | null) => void;
  /**
   * Whether a thread-details page places the built-in view, reported when the page mounts and on
   * each change. Until then the host shows its own view, as a page that never loads leaves it.
   */
  readonly onOriginal?: (placement: OriginalPlacement) => void;
  /** A sidebar collection page's answer; the host checks its revision before applying it. */
  readonly onCollection?: (result: SidebarCollectionRuntimeResult) => void;
  /** A rows page's sizes; the host checks their revision against the layout it sent. */
  readonly onRowSizes?: (sizes: PluginRowSizes) => void;
  /** The page's content height, for a host that sizes the page to its content. */
  readonly onSize?: (height: number) => void;
  /** A file preview's quoted lines, checked against the text the host sent. */
  readonly onQuote?: (range: FilePreviewQuoteRange) => void;
  /** A command mount's result, reported once. */
  readonly onCommandResult?: (result: PluginRuntimeCommandResult) => void;
  /** A composer intent mount's answer, reported once. */
  readonly onIntentResult?: (result: IntentAnswer) => void;
  /** A composer context mount's answer, reported once. */
  readonly onContextResult?: (result: ComposerContextAnswer) => void;
  /** How a drafts history's recovery of an outbox message ended; informational only. */
  readonly onDraftsSettle?: (id: string, arrived: boolean) => void;
  /** A drafts mount's answer to one step; the driver decides which answers count. */
  readonly onDraftsResult?: (result: DraftsResult) => void;
  /** A drafts mount's answer to one rewind question; the driver decides which answers count. */
  readonly onDraftsRewindResult?: (result: DraftsRewindResult) => void;
  /** The plugin drew its screen view, reported once for each page load. */
  readonly onScreenViewReady?: () => void;
  /** A search mount's results, with the query they answer. Each opens a page of its own plugin. */
  readonly onSearchResults?: (results: SearchResults, query: string) => void;
  /**
   * The page shows data it cannot be sent a newer copy of, as an older server's code view page
   * cannot: the view loads the page again, which mounts it with the data as it is now.
   */
  readonly onStale?: () => void;
}) {
  const { mount, handlers, send } = input;
  // Only the linked-items view takes new rows and arranges the host's; file actions remount.
  const isLinkedItems = mount.surface === "view" && mount.view === "thread.linked-items";
  // Views that keep a placeholder for a built-in view the host draws natively over it.
  // A settings section whose data the page draws has no native view of the client's to place.
  const isThreadDetails =
    mount.surface === "view" &&
    (mount.view === "thread.details" ||
      (mount.view === "settings.section" && mount.body === undefined));
  // What the current page load has said about the built-in view. Its layout effect posts this
  // before the page reports itself mounted, so the host never hides its own view for a page that
  // keeps it.
  let original = startOriginalLoad();
  /** The native rows' height, which the page's placeholder takes. */
  let originalHeight: number | null = null;
  // Requests owed to the current page load. Each `ready`, detach and dispose starts a new load, so
  // an earlier load's handler, even one that ignores its abort, can never answer or clear a request
  // the next load sent under the same id.
  let ledger = EMPTY_LEDGER;
  const controllers = new Map<number, AbortController>();
  /** Who made each open request of a screen view, and the project a `go` leads to. */
  const askers = new Map<
    number,
    { readonly asked: ViewAsker | undefined; readonly goesTo: string | null }
  >();
  let viewReady = false;
  /** Each running watch's frame awaiting the page's `feedAck`. */
  const feeds = new Map<
    number,
    { readonly controller: AbortController; readonly seq: number; readonly resolve: () => void }
  >();
  const releaseFeed = (id: number, controller?: AbortController) => {
    const pending = feeds.get(id);
    if (pending === undefined || (controller !== undefined && pending.controller !== controller))
      return;
    feeds.delete(id);
    pending.resolve();
  };
  let disposed = false;
  let commandSettled = false;
  let intentSettled = false;
  let contextSettled = false;
  // A page opens with what applies when it is ready, not when the host was made: a settings page's
  // values and the linked items' rows. A reload mounts them again. A sidebar collection's lists are
  // replayed by the view once the page mounts.
  let latest = mount;
  let ready = false;
  // The server's page predates what this client mounts a code view with, so it is mounted and kept
  // as that older page reads it.
  let olderPage = false;
  // The app's latest appearance: sent to a mounted page as it changes, and to every later load.
  let theme = input.theme;
  /** The search query the host last sent. Results for any other are stale. */
  let currentSeq = -1;
  let currentQuery = "";
  // Each page load must mount or fail within the deadline. An older server's app page never
  // speaks, and an older page may say `ready` and ignore its mount; neither may spin forever.
  let load: PageLoad = "waiting";
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const stopDeadline = () => {
    clearTimeout(deadline);
    deadline = undefined;
  };
  const armDeadline = () => {
    stopDeadline();
    // oxlint-disable-next-line effecttsgo/global-timers -- Both mobile clients drive the host outside an Effect runtime.
    deadline = setTimeout(() => {
      deadline = undefined;
      if (disposed || !pageLoadTimesOut(load)) return;
      // The load has failed: its work is cancelled and nothing it posts later counts.
      load = "timedOut";
      startNextPage();
      input.onState({ status: "failed", reason: "incompatible" });
    }, PLUGIN_RUNTIME_READY_DEADLINE_MS);
  };

  const startNextPage = () => {
    for (const controller of controllers.values()) controller.abort();
    controllers.clear();
    askers.clear();
    viewReady = false;
    ledger = startPage(ledger);
    ready = false;
    original = startOriginalLoad();
  };
  // The deadline runs from when a web view starts loading the page (`loadStarted`), not from when
  // the host is made: a view with no connection renders no web view, and must not time out.

  const answer = (id: number, result: unknown) => {
    if (!disposed) send({ _tag: "response", id, result });
  };

  const authorize = <M extends PluginRuntimeMethod>(method: M, params: PluginRuntimeParams<M>) => {
    // A screen view changes place and thread while it is mounted, and a code view's grants arrive
    // and change as data, so their calls are judged by what the host holds now. Every other surface
    // keeps the scope it was mounted with.
    const mount =
      input.mount.surface === "screen.view" || input.mount.surface === "pull-request.code-view"
        ? latest
        : input.mount;
    if (!(PluginRuntimeMethods[method].surfaces as ReadonlyArray<string>).includes(mount.surface))
      return false;
    // A shared capability's own rule decides its calls; the host repeats none of them.
    const admitted = capabilityAdmission(mount, method, params, { latest, commandSettled });
    if (admitted !== undefined) return admitted;
    // A page opens only its own plugin's pages; the client still checks the page is active.
    if (method === "page.open") {
      const { pageId } = params as PluginRuntimeParams<"page.open">;
      return (
        (mount.surface === "navigation.page" || mount.surface === "settings.page") &&
        opensOwnPluginPage(mount.contributionId, pageId)
      );
    }
    // A page reaches only its own plugin, a host view only its admitted releases and a search only
    // its admitted sources, and only when the host gave the mount a context.
    if (isPluginRuntimeFeatureMethod(method)) {
      const { identity } = params as PluginRuntimeParams<"feature.invoke">;
      const caller =
        mount.surface === "screen.view" ? { ...mount, feature: mount.state.feature } : mount;
      return mayCallFeature(caller, identity, method === "feature.command" ? "command" : "read");
    }
    if (
      mount.surface === "screen.view" ||
      mount.surface === "navigation.page" ||
      mount.surface === "search.source" ||
      mount.surface === "file.preview" ||
      mount.surface === "file.preview.actions"
    )
      return false;
    // A code view calls only what the data the host last sent offers, so a read or grant withdrawn
    // since the page mounted is refused here; the client checks its own again.
    if (method === "feature.read") {
      const { operation } = params as PluginRuntimeParams<"feature.read">;
      return mount.surface === "pull-request.code-view" && codeViewOffers(mount, operation);
    }
    if (method === "projectCode.query")
      return mount.surface === "pull-request.code-view" && mount.canQueryProjectCode;
    // Only what the section data the host last sent offers; the client checks its own again.
    if (method === "settingsSection.act") {
      const { action } = params as PluginRuntimeParams<"settingsSection.act">;
      return (
        latest.surface === "view" &&
        latest.view === "settings.section" &&
        sectionOffers(latest.body, action)
      );
    }
    if (method === "settings.set" || method === "settings.reset") {
      const { fieldId } = params as PluginRuntimeParams<"settings.reset">;
      return mount.surface === "settings.page" && settingsPageMayWrite(mount, fieldId);
    }
    return true;
  };

  const request = <M extends PluginRuntimeMethod>(
    id: number,
    method: M,
    raw: unknown,
    asked: ViewAsker | undefined,
  ) => {
    const admitted = admitRequest(ledger, id);
    if (admitted === null) return;
    // Sent before the page heard of its new place or thread, so it never runs there.
    if (latest.surface === "screen.view" && !ownsRequest(asked, latest.state))
      return answer(id, { ok: false, code: "cancelled" });
    let params: PluginRuntimeParams<M>;
    try {
      params = decoders[method](raw);
    } catch {
      return answer(id, { ok: false, code: "invalid-input" });
    }
    if (!authorize(method, params)) return answer(id, { ok: false, code: "forbidden" });
    if (ledger.open.length >= MAX_IN_FLIGHT) return answer(id, { ok: false, code: "busy" });
    // A handler starts before the request returns, so composer edits apply in the order the page
    // sent them. A new turn settles later; a page that reloads or leaves first never hears it.
    const handle = handlers()[method] as
      | ((
          params: PluginRuntimeParams<M>,
          signal: AbortSignal,
          feed: (update: unknown) => Promise<void>,
        ) => Promise<unknown>)
      | undefined;
    if (!handle) return answer(id, { ok: false, code: "unavailable" });
    const controller = new AbortController();
    const key = { page: admitted.page, id };
    ledger = admitted;
    controllers.set(id, controller);
    askers.set(id, {
      asked,
      goesTo:
        method === "screenView.go"
          ? (params as PluginRuntimeParams<"screenView.go">).projectId
          : null,
    });
    const settle = (result: () => unknown) => {
      const settled = settleRequest(ledger, key);
      ledger = settled.ledger;
      if (controllers.get(id) === controller) {
        controllers.delete(id);
        askers.delete(id);
      }
      // Only this request's own frame: an earlier load's late settlement never frees a newer
      // request's frame under the same id.
      releaseFeed(id, controller);
      if (settled.answer) answer(id, result());
    };
    let seq = 0;
    // A timeout, reload, detach, dispose or the page's cancel aborts the request: a frame still
    // waiting for its acknowledgement stops holding the watch open.
    if (isPluginRuntimeFeedMethod(method))
      controller.signal.addEventListener("abort", () => releaseFeed(id, controller), {
        once: true,
      });
    // One frame at a time: the next waits until the page applied this one, or the request ended.
    const feed = (update: unknown): Promise<void> => {
      if (!isPluginRuntimeFeedMethod(method) || controller.signal.aborted || disposed)
        return Promise.resolve();
      if (JSON.stringify(update).length > MAX_FEED_FRAME_CHARS)
        return Promise.reject(new RangeError("plugin runtime feed frame too large"));
      const frame = seq++;
      return new Promise<void>((resolve) => {
        releaseFeed(id, controller);
        feeds.set(id, { controller, seq: frame, resolve });
        send({ _tag: "feed", id, seq: frame, update });
      });
    };
    handle(params, controller.signal, feed).then(
      (result) =>
        settle(() => (controller.signal.aborted ? { ok: false, code: "cancelled" } : result)),
      () =>
        settle(() => ({
          ok: false,
          code: controller.signal.aborted ? "cancelled" : "unavailable",
        })),
    );
  };

  return {
    receive(raw: string) {
      if (disposed) return;
      const message = decodePluginRuntimeOutbound(raw);
      if (message === null || !pageMessageCounts(load)) return;
      // An older server's page cannot read a code view's newer fields and refuses the mount. It
      // gets the mount it could always read, so the view opens as it did before those fields; the
      // load and its deadline go on.
      if (
        message._tag === "failed" &&
        latest.surface === "pull-request.code-view" &&
        retriesAsOlderPage({
          reason: message.reason,
          sentMount: ready,
          mounted: load !== "waiting",
          older: olderPage,
        })
      ) {
        olderPage = true;
        latest = {
          surface: latest.surface,
          contributionId: latest.contributionId,
          ...olderPageCodeView(latest),
        };
        return send({ _tag: "mount", mount: latest, theme, locale: input.locale });
      }
      const before = load;
      load = nextPageLoad(load, message._tag);
      if (load !== "waiting") stopDeadline();
      // A page that speaks is loading, even if the view missed its start; never extend a running one.
      else if (before !== "waiting" || deadline === undefined) armDeadline();
      switch (message._tag) {
        case "ready":
          // A new page load: whatever the previous load asked is no longer owed to anyone, and it
          // mounts with the rows and values that apply now.
          startNextPage();
          ready = true;
          send({ _tag: "mount", mount: latest, theme, locale: input.locale });
          if (isThreadDetails && originalHeight !== null)
            send({ _tag: "originalHeight", height: originalHeight });
          return input.onState({ status: "loading" });
        case "mounted":
          if (isThreadDetails) {
            const mounted = mountOriginal(original);
            original = mounted.load;
            input.onOriginal?.(mounted.report);
          }
          return input.onState({ status: "mounted" });
        case "failed":
          return input.onState({ status: "failed", reason: message.reason });
        case "cancel":
          controllers.get(message.id)?.abort();
          return;
        case "feedAck":
          if (feeds.get(message.id)?.seq === message.seq) releaseFeed(message.id);
          return;
        case "arrangement":
          if (isLinkedItems) input.onArrangement?.(message.arrangement);
          return;
        case "original":
          if (!isThreadDetails) return;
          {
            const received = receiveOriginal(
              original,
              message.shown ? { shown: true, top: message.top ?? 0 } : { shown: false },
            );
            original = received.load;
            if (received.report) input.onOriginal?.(received.report);
          }
          return;
        case "collection":
          if (mount.surface === "sidebar.collection") input.onCollection?.(message.result);
          return;
        case "rowSizes":
          if (mount.surface === "rows") input.onRowSizes?.(message.sizes);
          return;
        case "size":
          return input.onSize?.(message.height);
        case "quote": {
          if (mount.surface !== "file.preview") return;
          const range = filePreviewQuoteRange(mount, message.startLine, message.endLine);
          if (range !== null) input.onQuote?.(range);
          return;
        }
        case "draftsSettle":
          if (mount.surface !== "composer.drafts") return;
          return input.onDraftsSettle?.(message.id, message.arrived);
        case "draftsResult": {
          if (mount.surface !== "composer.drafts") return;
          const { _tag: _draftsTag, ...result } = message;
          return input.onDraftsResult?.(result);
        }
        case "draftsRewindResult": {
          if (mount.surface !== "composer.drafts") return;
          const { _tag: _rewindTag, ...result } = message;
          return input.onDraftsRewindResult?.(result);
        }
        case "contextResult":
          if (mount.surface !== "composer.context" || !takesContextAnswer(contextSettled)) return;
          contextSettled = true;
          return input.onContextResult?.(message.result);
        case "intentResult":
          if (mount.surface !== "composer.intent" || !takesIntentAnswer(intentSettled)) return;
          intentSettled = true;
          return input.onIntentResult?.(message.result);
        case "commandResult":
          if (mount.surface !== "command" || !takesCommandResult(commandSettled)) return;
          commandSettled = true;
          return input.onCommandResult?.(message.result);
        case "searchResults": {
          if (mount.surface !== "search.source" || !acceptsSearchResults(currentSeq, message.seq))
            return;
          const { _tag, ...results } = message;
          const pluginId = searchResultsOwner(mount.admitted, results.sourceId);
          if (pluginId === undefined) return;
          // A source opens only its own plugin's pages.
          return input.onSearchResults?.(
            { ...results, results: [...ownPages(results.results, pluginId)] },
            currentQuery,
          );
        }
        case "request":
          return request(message.id, message.method, message.params, message.asked);
        case "screenViewReady":
          if (mount.surface !== "screen.view" || viewReady) return;
          viewReady = true;
          return input.onScreenViewReady?.();
      }
    },
    /** Sends a mounted composer part the native draft as it is now. */
    updateComposer(state: Pick<ComposerSurfaceMount, "composer" | "thread" | "editor">) {
      if (disposed || latest.surface !== "composer.surface") return;
      latest = { ...latest, ...state };
      if (ready) send({ _tag: "composerUpdate", ...state });
    },
    /** Sends a mounted view its current data. */
    update(data: HostViewData) {
      if (disposed || latest.surface !== "view") return;
      // Each view takes only its own kind of data.
      if (latest.view === "thread.linked-items" && "items" in data) latest = { ...latest, data };
      else if (latest.view === "thread.details" && !("items" in data)) latest = { ...latest, data };
      else return;
      send({ _tag: "update", data });
    },
    /**
     * Sends a mounted code view its review data and grants as they are now. Data of another head or
     * commit is dropped: that review needs a new page. A page that loads later mounts with the latest.
     */
    codeView({ props, featureContext, canQueryProjectCode, feature }: PullRequestCodeViewData) {
      if (disposed || latest.surface !== "pull-request.code-view") return;
      const data = { props, featureContext, canQueryProjectCode };
      if (!sameCodeViewReview(latest, data)) return;
      const { surface, contributionId } = latest;
      if (olderPage) {
        // An older page takes no data after its mount. When what it shows changed, the view loads
        // it again, as a phone did for every such change before data could be sent.
        const next = olderPageCodeView(data);
        const changed = JSON.stringify(next) !== JSON.stringify(olderPageCodeView(latest));
        latest = { surface, contributionId, ...next };
        if (ready && changed) input.onStale?.();
        return;
      }
      // Built whole: a feature context the host no longer gives is taken away, not left behind.
      const next = { ...data, ...(feature ? { feature } : {}) };
      latest = { surface, contributionId, ...next };
      if (ready) send({ _tag: "codeView", ...next });
    },
    /** The native rows' height, for the placeholder a thread-details page keeps for them. */
    originalHeight(height: number) {
      if (disposed || !isThreadDetails || height === originalHeight) return;
      originalHeight = height;
      if (ready) send({ _tag: "originalHeight", height });
    },
    /**
     * The connection that answered the page's calls changed: cancel what it was asked. The page stays
     * mounted and keeps its own state; each cancelled call answers `cancelled`.
     */
    cancelRequests() {
      if (disposed) return;
      for (const controller of controllers.values()) controller.abort();
    },
    /**
     * The page is gone, reloading or crashed: cancel its work. The host stays usable, and the next
     * page load mounts afresh when it posts `ready`.
     */
    detach() {
      if (disposed) return;
      startNextPage();
      load = "waiting";
      // Nothing loads until the view starts a web view again, however long it is offline.
      stopDeadline();
    },
    /**
     * A web view started loading the page. After a load that mounted, failed or timed out, this is a
     * new page: the earlier one's work is cancelled and nothing it asked is answered. The load is
     * bounded from now.
     */
    loadStarted() {
      if (disposed) return;
      if (load !== "waiting") {
        startNextPage();
        load = "waiting";
      }
      armDeadline();
    },
    /**
     * A failure the view saw itself: a load error, an HTTP status or a crashed renderer. It ends the
     * current load with that reason, so the deadline cannot later replace it, and cancels its work.
     */
    fail(reason: Extract<PluginRuntimeHostState, { status: "failed" }>["reason"]) {
      if (disposed || !pageMessageCounts(load)) return;
      load = nextPageLoad(load, "failed");
      stopDeadline();
      startNextPage();
      input.onState({ status: "failed", reason });
    },
    /**
     * The app's appearance, override included. A mounted page restyles in place, keeping its
     * selection and pending work; a page that loads later mounts with it.
     */
    setTheme(next: "light" | "dark") {
      if (disposed || next === theme) return;
      theme = next;
      if (ready) send({ _tag: "theme", theme: next });
    },
    /**
     * Moves a mounted screen view to a new state. What the page asked for an owner it no longer has
     * is answered first, and never again. False when the state needs a new page.
     */
    updateScreenView(state: ScreenViewState): boolean {
      if (disposed || latest.surface !== "screen.view" || !keepsPage(latest.state, state))
        return false;
      latest = { ...latest, state };
      for (const [id, { asked, goesTo }] of askers) {
        if (ownsRequest(asked, state)) continue;
        controllers.get(id)?.abort();
        controllers.delete(id);
        askers.delete(id);
        ledger = settleRequest(ledger, { page: ledger.page, id }).ledger;
        // A trip ends its own stay by arriving, perhaps before its handler settles.
        answer(
          id,
          goesTo === state.place.projectId
            ? { status: "completed" }
            : { ok: false, code: "cancelled" },
        );
      }
      if (ready) send({ _tag: "screenView", state });
      return true;
    },
    /**
     * Sends a mounted panel, or a screen view whose thread is here, its thread's activity. A
     * snapshot of another scope is dropped; a reloaded page mounts with the latest one.
     */
    activity(snapshot: ActivitySnapshot) {
      if (disposed) return;
      if (latest.surface === "screen.view") {
        const activity = bridgedActivity(snapshot);
        const state = withThreadActivity(latest.state, activity);
        if (state === latest.state) return;
        latest = { ...latest, state };
        if (ready) send({ _tag: "activity", snapshot: activity });
        return;
      }
      if (latest.surface !== "workspace.panel") return;
      const { scope } = latest;
      if (
        snapshot.scope.environmentId !== scope.environmentId ||
        snapshot.scope.projectId !== scope.projectId ||
        snapshot.scope.threadId !== scope.threadId
      )
        return;
      const activity = bridgedActivity(snapshot);
      latest = { ...latest, activity };
      if (ready) send({ _tag: "activity", snapshot: activity });
    },
    /** Sends a mounted settings page what now applies, after a save from this client or another. */
    settings(values: SettingsPageMount["values"]) {
      if (disposed || latest.surface !== "settings.page") return;
      latest = { ...latest, values };
      if (ready) send({ _tag: "settings", values });
    },
    /** Sends a settings section's page its data as the client reads it now. */
    sectionBody(body: SettingsSectionBody) {
      if (disposed || latest.surface !== "view" || latest.view !== "settings.section") return;
      if (latest.data.sectionId !== body._tag) return;
      latest = { ...latest, body };
      if (ready) send({ _tag: "sectionBody", body });
    },
    /**
     * The saved view choices of a host view's plugins, after a save or once the client has read them.
     * A reloaded page mounts with the latest.
     */
    viewPreferences(preferences: ViewPreferenceSnapshot) {
      if (
        disposed ||
        latest.surface !== "view" ||
        (latest.view !== "thread.linked-items" && latest.view !== "thread.details")
      )
        return;
      latest = { ...latest, preferences };
      if (ready) send({ _tag: "viewPreferences", preferences });
    },
    /** Sends a mounted browser mount what its tab now shows and allows. */
    browser(data: BrowserViewData) {
      if (disposed || latest.surface !== "browser") return;
      latest = { ...latest, data };
      if (ready) send({ _tag: "browser", data });
    },
    /** Sends a rows page the rows now on screen. A page that loads later mounts with them. */
    rows(layout: PluginRowsLayout) {
      if (disposed || latest.surface !== "rows") return;
      latest = { ...latest, layout };
      if (ready) send({ _tag: "rows", layout });
    },
    /** Sends a mounted sidebar collection page the threads of a new revision. */
    updateCollection(collection: SidebarCollectionRuntimeInput) {
      if (!disposed && mount.surface === "sidebar.collection")
        send({ _tag: "collection", input: collection });
    },
    /** Sends a drafts mount its next step. */
    draftsTick(tick: DraftsTick) {
      if (disposed || mount.surface !== "composer.drafts") return;
      send({ _tag: "draftsTick", ...tick });
    },
    /** Asks a drafts mount's history about the host's rewind copies. */
    draftsRewind(rewind: DraftsRewind) {
      if (disposed || mount.surface !== "composer.drafts") return;
      send({ _tag: "draftsRewind", ...rewind });
    },
    /** Sends a search mount's next query. Results of earlier queries are dropped from now on. */
    query(query: string) {
      if (disposed || mount.surface !== "search.source") return;
      currentSeq++;
      currentQuery = query.trim().slice(0, 256);
      send({ _tag: "query", seq: currentSeq, query: currentQuery });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stopDeadline();
      startNextPage();
    },
  };
}

export type PluginRuntimeHost = ReturnType<typeof createPluginRuntimeHost>;

/**
 * The state a view records for what its host or web view reports. A failure while the environment
 * is away is recorded as a page still to load, so the view lets the page go and loads it again on
 * reconnect instead of calling the plugin broken.
 */
export function recordedPageState(
  next: PluginRuntimeHostState,
  connected: boolean,
): PluginRuntimeHostState {
  return runtimePageStatus(next.status, connected) === next.status ? next : { status: "loading" };
}

/**
 * How far the host pads the runtime page's native frame: clear of a bar above, and of the keyboard
 * or else the bottom safe area. The page pads its own sides by `env(safe-area-inset-*)`; screen-wide
 * insets would also pad a split view's detail column, which never reaches the notch.
 */
export function pluginRuntimeFrameInsets(input: {
  readonly barOverlap: number;
  readonly bottomInset: number;
  readonly keyboardHeight: number;
  /** The page draws to the screen's bottom edge, and learns from its web view what covers it. */
  readonly edgeToEdge?: boolean;
}): { readonly paddingTop: number; readonly paddingBottom: number } {
  return {
    paddingTop: input.barOverlap,
    paddingBottom: Math.max(input.edgeToEdge ? 0 : input.bottomInset, input.keyboardHeight),
  };
}

/**
 * Why the runtime page failed to load from its server. A server that answers 404 predates the
 * runtime page, so the page needs a newer T3 Code there; any other failure is the load itself.
 */
export function runtimePageLoadFailure(httpStatus: number): "incompatible" | "load-failed" {
  return httpStatus === 404 ? "incompatible" : "load-failed";
}
