import { useAtomValue } from "@effect/atom-react";
import type { FilePreviewQuoteRange } from "@t3tools/client-runtime/pluginRuntime/filePreviewQuote";
import {
  createPluginRuntimeHost,
  pluginRuntimeFrameInsets,
  runtimePageAddress,
  type PluginRuntimeCommandResult,
  type PluginRuntimeFailure,
  type PluginRuntimeHandlers,
  type PluginRuntimeHost,
  type PluginRuntimeHostState,
} from "@t3tools/client-runtime/pluginRuntime/host";
import type { IntentAnswer } from "@t3tools/client-runtime/pluginRuntime/intentRules";
import type { OriginalPlacement } from "@t3tools/client-runtime/pluginRuntime/threadDetailsRules";
import {
  type BrowserViewData,
  pluginRuntimeDelivery,
  pluginRuntimeUrl,
  type ComposerSurfaceMount,
  type HostViewData,
  type PluginRuntimeArrangement,
  type PluginRuntimeMount,
  type PullRequestCodeViewData,
  type SettingsPageMount,
  type PluginRowSizes,
  type PluginRowsLayout,
  type SidebarCollectionRuntimeInput,
  type SidebarCollectionRuntimeResult,
  type ScreenViewState,
  type SearchResults,
  type WorkspacePanelMount,
  type ComposerContextAnswer,
  type SettingsSectionBody,
  type DraftsResult,
  type DraftsRewind,
  type DraftsRewindResult,
  type DraftsTick,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import { screenViewUpdateKey } from "@t3tools/client-runtime/pluginRuntime/screenViewHost";
import type { ViewPreferenceSnapshot } from "@t3tools/client-runtime/pluginRuntime/viewPreferences";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import { environmentSession } from "../../state/server.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useAppearance, useTheme } from "../../ui/theme.ts";
import { WebView } from "../../ui/WebView.tsx";
import { TextButton } from "../forge/ForgeUI.tsx";
import { pluginRuntimeWebViewEvents } from "./runtimeWebViewEvents.ts";

/** Why a page shows nothing, and what the user can do about it. */
export function usePluginRuntimeFailureText() {
  const m = useMessages();
  return (name: string, reason: PluginRuntimeFailure): string => {
    switch (reason) {
      case "offline":
        return m(msg`Connect to this environment to open ${{ name }}.`);
      case "unavailable":
        return m(msg`${{ name }} isn't running on this environment.`);
      case "incompatible":
        return m(
          msg`${{ name }} needs a newer version of T3 Code on this environment to open on this device.`,
        );
      case "load-failed":
      case "crashed":
        return m(msg`${{ name }} couldn't load. Check that the plugin is running and try again.`);
    }
  };
}

/**
 * A plugin's browser contribution, rendered by the server's plugin runtime page. The page holds no
 * session: it reaches this client only through the bridge, which answers what the mounted surface
 * may ask and nothing else. Give it a key per mount; a new mount needs a new page.
 */
/** How the host sends a mounted drafts page its steps and its questions about rewind copies. */
export interface DraftsChannel {
  readonly tick: (tick: DraftsTick) => void;
  readonly rewind: (rewind: DraftsRewind) => void;
}

export function PluginRuntimeView(props: {
  readonly environmentId: EnvironmentId;
  readonly mount: PluginRuntimeMount;
  readonly handlers: PluginRuntimeHandlers;
  readonly label: string;
  /** Sizes the page to its content, for a strip beside a native view. */
  readonly fitContent?: boolean;
  /** Current rows of a mounted host view; sent to the page whenever they change. */
  readonly viewData?: HostViewData;
  /** A code view's review data and grants as they are now; sent to the page whenever they change. */
  readonly codeView?: PullRequestCodeViewData;
  readonly onArrangement?: (arrangement: PluginRuntimeArrangement | null) => void;
  /** Where a thread-details page places the built-in view, once it mounts and on each change. */
  readonly onOriginal?: (placement: OriginalPlacement) => void;
  /** The native built-in rows' height, which a thread-details page keeps clear for them. */
  readonly originalHeight?: number;
  /** A page-drawn settings section's data as the client reads it now; sent again on each change. */
  readonly sectionBody?: SettingsSectionBody;
  /** A composer part's native draft as it is now; sent to the page whenever it changes. */
  readonly composerState?: Pick<ComposerSurfaceMount, "composer" | "thread" | "editor">;
  readonly onCommandResult?: (result: PluginRuntimeCommandResult) => void;
  /** A composer intent mount's answer. */
  readonly onIntentResult?: (result: IntentAnswer) => void;
  /** A composer context mount's answer, once. */
  readonly onContextResult?: (result: ComposerContextAnswer) => void;
  /** A drafts mount's answers to its steps. */
  readonly onDraftsResult?: (result: DraftsResult) => void;
  /** A drafts mount's answers to questions about the host's rewind copies. */
  readonly onDraftsRewindResult?: (result: DraftsRewindResult) => void;
  /** Hands over how to send a drafts mount its steps and questions once mounted; null after. */
  readonly onDraftsChannel?: (channel: DraftsChannel | null) => void;
  /** The page could not load or run, or this environment has no runtime page. */
  readonly onFailed?: (reason: PluginRuntimeFailure) => void;
  /** The page loads: at first, and again after its process ended. */
  readonly onLoading?: () => void;
  /** Where a screen's live view stands now; a mounted page is told whenever it changes. */
  readonly screenView?: ScreenViewState;
  /** The plugin drew its live view, once for each page load. */
  readonly onScreenViewReady?: () => void;
  /** Mounts a fresh page under a new key; a full page that failed offers it. */
  readonly onRetry?: () => void;
  /** A file preview's quoted lines, already checked against the text the mount carries. */
  readonly onQuote?: (range: FilePreviewQuoteRange) => void;
  /** What a browser mount's tab now shows and allows; sent whenever it changes. */
  readonly browserData?: BrowserViewData;
  /** A host view's plugins' saved choices; a mounted page reads each save the app keeps. */
  readonly viewPreferences?: ViewPreferenceSnapshot;
  /** What now applies to a mounted settings page's fields; sent whenever it changes. */
  readonly settingsValues?: SettingsPageMount["values"];
  /** Runs the page out of sight, for a surface that only answers the host. */
  readonly headless?: boolean;
  /** Fills a box the host already placed clear of the bar, home indicator and keyboard. */
  readonly boxed?: boolean;
  /** Draws the page to the screen's bottom edge, as the app's own full-screen lists do. */
  readonly edgeToEdge?: boolean;
  /**
   * Lays the page over the host's own views, filling the parent, and takes touches only in these
   * host-placed regions (flat x, y, width, height groups in points). Elsewhere touches reach the
   * views behind. A page that cannot load leaves them as they are.
   */
  readonly touchRegions?: ReadonlyArray<number>;
  /** Hides an overlay page, as while the list under it moves and its slots are stale. */
  readonly overlayHidden?: boolean;
  /** The rows a rows page shows now; sent whenever they change. */
  readonly rowsLayout?: PluginRowsLayout;
  readonly onRowSizes?: (sizes: PluginRowSizes) => void;
  /** Each list's current threads on a mounted sidebar collection; sent whenever they change. */
  readonly collectionInputs?: ReadonlyArray<SidebarCollectionRuntimeInput>;
  /** The page's answer, or null once it fails and arranges nothing. */
  readonly onCollection?: (result: SidebarCollectionRuntimeResult | null) => void;
  /** A search mount's current query, sent once the page is ready and again on each change. */
  readonly query?: string;
  /** A search mount's results, with the query they answer. */
  readonly onSearchResults?: (results: SearchResults, query: string) => void;
  /** A workspace panel's current activity; sent whenever the work it shows changes. */
  readonly activity?: WorkspacePanelMount["activity"];
}) {
  const m = useMessages();
  const failureText = usePluginRuntimeFailureText();
  const locale = useLocale();
  const theme = useTheme();
  const appearance = useAppearance();
  const connection = Option.getOrNull(
    useAtomValue(environmentSession.preparedConnectionValueAtom(props.environmentId)),
  );
  const connectedUrl = connection === null ? null : pluginRuntimeUrl(connection.httpBaseUrl);
  const [lastUrl, setLastUrl] = useState(connectedUrl);
  if (connectedUrl !== null && connectedUrl !== lastUrl) setLastUrl(connectedUrl);
  const [state, setState] = useState<PluginRuntimeHostState>({ status: "loading" });
  // A mounted page the reader looks at stays through a lost connection; its calls end, it does not.
  // A screen's live view leaves instead: its screen shows its list while the environment is away.
  const runtimeUrl = runtimePageAddress({
    connected: connectedUrl,
    last: lastUrl,
    status: state.status,
    standalone: !(
      props.fitContent ||
      props.headless ||
      props.touchRegions !== undefined ||
      props.screenView !== undefined
    ),
  });
  const handlers = useRef(props.handlers);
  // Answers reach the latest review data, not the data at mount.
  useLayoutEffect(() => {
    handlers.current = props.handlers;
  });
  const overlay = props.touchRegions !== undefined;
  const fullPage = !props.fitContent && !props.headless && !props.boxed && !overlay;
  // The page declares `viewport-fit=cover`, so its web view never insets it. Only a full page reads
  // the top edge, which moves with every frame of a minimizing bar. Android's bar is above the page.
  const { top } = useSafeArea(...(fullPage && Platform.OS === "ios" ? (["top"] as const) : []));
  const bottomInset = useBottomInset();
  const frame = fullPage
    ? pluginRuntimeFrameInsets({
        barOverlap: top,
        bottomInset,
        // An iOS web view scrolls its page clear of the keyboard itself.
        keyboardHeight: 0,
        // Android's web view does not tell its page what covers the edge.
        edgeToEdge: props.edgeToEdge === true && Platform.OS === "ios",
      })
    : undefined;
  const host = useRef<PluginRuntimeHost | null>(null);
  const searchResults = useEffectEvent((results: SearchResults, query: string) =>
    props.onSearchResults?.(results, query),
  );
  const [events] = useState(() => pluginRuntimeWebViewEvents({ setState }));
  const isConnected = connectedUrl !== null;
  // A failure is read against the connection as it is when it happens.
  useLayoutEffect(() => {
    events.setConnected(isConnected);
  }, [events, isConnected]);
  const [height, setHeight] = useState(0);
  // Counts the pages loaded because the one shown could not be sent newer data.
  const [pageLoad, setPageLoad] = useState(0);
  const arrange = useEffectEvent((arrangement: PluginRuntimeArrangement | null) =>
    props.onArrangement?.(arrangement),
  );
  const original = useEffectEvent((placement: OriginalPlacement) => props.onOriginal?.(placement));
  const commandResult = useEffectEvent((result: PluginRuntimeCommandResult) =>
    props.onCommandResult?.(result),
  );
  const intentResult = useEffectEvent((result: IntentAnswer) => props.onIntentResult?.(result));
  const draftsResult = useEffectEvent((result: DraftsResult) => props.onDraftsResult?.(result));
  const draftsRewindResult = useEffectEvent((result: DraftsRewindResult) =>
    props.onDraftsRewindResult?.(result),
  );
  const draftsChannel = useEffectEvent((channel: DraftsChannel | null) =>
    props.onDraftsChannel?.(channel),
  );
  const contextResult = useEffectEvent((result: ComposerContextAnswer) =>
    props.onContextResult?.(result),
  );
  const failed = useEffectEvent((reason: PluginRuntimeFailure) => props.onFailed?.(reason));
  const loading = useEffectEvent(() => props.onLoading?.());
  const screenViewReady = useEffectEvent(() => props.onScreenViewReady?.());
  const quote = useEffectEvent((range: FilePreviewQuoteRange) => props.onQuote?.(range));
  const collect = useEffectEvent((result: SidebarCollectionRuntimeResult | null) =>
    props.onCollection?.(result),
  );
  const rowSizes = useEffectEvent((sizes: PluginRowSizes) => props.onRowSizes?.(sizes));
  const start = useEffectEvent(() =>
    createPluginRuntimeHost({
      mount: props.mount,
      theme: appearance,
      locale,
      handlers: () => handlers.current,
      send: (message) => events.deliver(pluginRuntimeDelivery(message)),
      onState: events.record,
      onArrangement: (arrangement) => arrange(arrangement),
      onOriginal: (placement) => original(placement),
      onCollection: (result) => collect(result),
      onRowSizes: (sizes) => rowSizes(sizes),
      onSize: setHeight,
      onCommandResult: (result) => commandResult(result),
      onQuote: (range) => quote(range),
      onIntentResult: (result) => intentResult(result),
      onContextResult: (result) => contextResult(result),
      onDraftsResult: (result) => draftsResult(result),
      onDraftsRewindResult: (result) => draftsRewindResult(result),
      onSearchResults: (results, query) => searchResults(results, query),
      onScreenViewReady: () => screenViewReady(),
      onStale: () => setPageLoad((load) => load + 1),
    }),
  );
  // One bridge per mounted page; leaving ends its pending host work.
  useEffect(() => {
    const created = start();
    host.current = created;
    events.setHost(created);
    return () => {
      created.dispose();
      host.current = null;
      events.setHost(null);
    };
  }, [events]);
  // A mounted page restyles in place when the app's appearance or override changes, keeping its
  // selection and pending work.
  useEffect(() => {
    host.current?.setTheme(appearance);
  }, [appearance]);

  const settingsJson =
    props.settingsValues === undefined ? null : JSON.stringify(props.settingsValues);
  // A mounted settings page shows saves from anywhere, as desktop does.
  useEffect(() => {
    if (settingsJson !== null) host.current?.settings(JSON.parse(settingsJson));
  }, [settingsJson]);
  const mounted = state.status === "mounted";
  // A drafts mount takes steps only while its page is mounted.
  useEffect(() => {
    if (!mounted) return;
    draftsChannel({
      tick: (tick) => host.current?.draftsTick(tick),
      rewind: (rewind) => host.current?.draftsRewind(rewind),
    });
    return () => draftsChannel(null);
  }, [mounted]);
  // The page answers queries once it has mounted; a new query cancels the last one there.
  useEffect(() => {
    if (mounted && props.query !== undefined) host.current?.query(props.query);
  }, [mounted, props.query]);

  const composerJson =
    props.composerState === undefined ? null : JSON.stringify(props.composerState);
  useEffect(() => {
    if (composerJson !== null) host.current?.updateComposer(JSON.parse(composerJson));
  }, [composerJson]);
  const screenViewKey = props.screenView ? screenViewUpdateKey(props.screenView) : null;
  const moveScreenView = useEffectEvent(() => {
    if (props.screenView) host.current?.updateScreenView(props.screenView);
  });
  // A mounted live view hears of its new place, thread and connection, and is never mounted again
  // for them. In the commit that brings new handlers, so none of them runs a call of an earlier
  // stay. Before its thread's activity, which the host takes only for the thread it stands with.
  useLayoutEffect(() => {
    if (screenViewKey !== null) moveScreenView();
  }, [screenViewKey]);
  // The panel shows the project's work as it changes; the page keeps its own state.
  useEffect(() => {
    if (props.activity !== undefined) host.current?.activity(props.activity);
  }, [props.activity]);
  // A page's calls answered by an earlier connection end with it, on every surface; the page stays
  // mounted.
  useEffect(() => {
    if (connection === null) return;
    return () => host.current?.cancelRequests();
  }, [connection]);

  const viewJson = props.viewData === undefined ? null : JSON.stringify(props.viewData);
  // The page holds its own copy of the host view's rows.
  useEffect(() => {
    if (viewJson !== null) host.current?.update(JSON.parse(viewJson));
  }, [viewJson]);
  const codeViewJson = props.codeView === undefined ? null : JSON.stringify(props.codeView);
  // The page holds its own copy of the review's files and grants, which the client loads more of.
  useEffect(() => {
    if (codeViewJson !== null) host.current?.codeView(JSON.parse(codeViewJson));
  }, [codeViewJson]);
  // The page keeps a placeholder as tall as the native rows it stands in for.
  useEffect(() => {
    if (props.originalHeight !== undefined) host.current?.originalHeight(props.originalHeight);
  }, [props.originalHeight]);
  const sectionJson = props.sectionBody === undefined ? null : JSON.stringify(props.sectionBody);
  // The page draws a settings section from the data the client reads now.
  useEffect(() => {
    if (sectionJson !== null) host.current?.sectionBody(JSON.parse(sectionJson));
  }, [sectionJson]);
  const preferencesJson =
    props.viewPreferences === undefined ? null : JSON.stringify(props.viewPreferences);
  // The app keeps each plugin's saved choices; the page reads what it kept last.
  useEffect(() => {
    if (preferencesJson !== null) host.current?.viewPreferences(JSON.parse(preferencesJson));
  }, [preferencesJson]);
  const browserJson = props.browserData === undefined ? null : JSON.stringify(props.browserData);
  // Plugins act on what the tab shows now; the host checks every action again regardless.
  useEffect(() => {
    if (browserJson !== null) host.current?.browser(JSON.parse(browserJson));
  }, [browserJson]);
  const rowsJson = props.rowsLayout === undefined ? null : JSON.stringify(props.rowsLayout);
  // The page lays out the rows the native list shows now.
  useEffect(() => {
    if (rowsJson !== null) host.current?.rows(JSON.parse(rowsJson));
  }, [rowsJson]);
  const collectionJson =
    props.collectionInputs === undefined ? null : JSON.stringify(props.collectionInputs);
  // The page answers the host's latest threads, including any sent before it loaded.
  useEffect(() => {
    if (collectionJson === null || state.status !== "mounted") return;
    const inputs: ReadonlyArray<SidebarCollectionRuntimeInput> = JSON.parse(collectionJson);
    for (const input of inputs) host.current?.updateCollection(input);
  }, [collectionJson, state.status]);
  // A removed strip, as after its last row is unlinked, arranges nothing. Its old answer must not
  // hide rows a new page has not seen.
  useEffect(() => () => arrange(null), []);
  // A failed page arranges nothing, so the host shows every row.
  useEffect(() => {
    if (state.status !== "failed") return;
    arrange(null);
    collect(null);
  }, [state.status]);
  const unreachable: PluginRuntimeFailure | null =
    runtimeUrl === null ? "offline" : state.status === "failed" ? state.reason : null;
  // A page that leaves with its connection or fails takes its pending host work with it, and the
  // command runner learns it will never answer.
  useEffect(() => {
    if (unreachable === null) return;
    host.current?.detach();
    failed(unreachable);
  }, [unreachable]);

  // A live view whose page starts again has drawn nothing yet, so its screen shows the list.
  useEffect(() => {
    if (state.status === "loading") loading();
  }, [state.status]);

  // A strip that cannot load leaves the native view as it is, like a failed view on the web.
  if (
    (props.fitContent || props.headless || overlay) &&
    (runtimeUrl === null || state.status === "failed")
  )
    return null;
  // No wrapper: a Nitro view takes every touch inside it, so the web view itself must be the layer.
  if (overlay && runtimeUrl !== null)
    return (
      <WebView
        source={{ url: runtimeUrl }}
        nested
        scrollEnabled={false}
        touchRegions={props.touchRegions}
        style={props.overlayHidden ? { opacity: 0 } : undefined}
        onAttach={events.onAttach}
        onMessage={events.onMessage}
        onLoadError={events.onLoadError}
        onTerminate={events.onTerminate}
        layout={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }}
      />
    );
  if (runtimeUrl === null || state.status === "failed")
    return (
      <View
        layout={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          padding: 24,
          ...frame,
        }}
      >
        <Text fontSize={15} color={theme.secondary} textAlign="center">
          {failureText(props.label, unreachable ?? "load-failed")}
        </Text>
        {runtimeUrl !== null && props.onRetry ? (
          <TextButton
            label={m(msg("Try again"))}
            onPress={props.onRetry}
            color={theme.primaryText}
          />
        ) : null}
      </View>
    );
  return (
    <View
      layout={
        props.headless
          ? { position: "absolute", width: 1, height: 1 }
          : props.fitContent
            ? { height }
            : { flex: 1, ...frame }
      }
      style={props.headless ? { opacity: 0 } : undefined}
    >
      <WebView
        // A new key is a new web view, which loads the page again.
        key={pageLoad}
        // Not ephemeral: a private store is thrown away with its view, so every view downloaded
        // the page's assets and the plugins' files again. The shared store has no session to give
        // the page: phones sign in with a bearer, so the server never sets its session cookie here.
        source={{ url: runtimeUrl }}
        // Left to inset itself, an edge-to-edge web view would end its page above the covered edge.
        nested={props.fitContent === true || props.headless === true || props.edgeToEdge === true}
        scrollEnabled={!props.fitContent && !props.headless}
        onAttach={events.onAttach}
        onMessage={events.onMessage}
        onLoadError={events.onLoadError}
        onTerminate={events.onTerminate}
        layout={{ flex: 1 }}
      />
      {state.status === "mounted" || props.fitContent || props.headless ? null : (
        <View
          layout={{
            position: "absolute",
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            alignItems: "center",
            justifyContent: "center",
          }}
          style={{ background: theme.screen }}
        >
          <ActivityIndicator />
        </View>
      )}
    </View>
  );
}
