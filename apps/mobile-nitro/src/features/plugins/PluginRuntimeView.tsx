import { useAtomValue } from "@effect/atom-react";
import type { FilePreviewQuoteRange } from "@t3tools/client-runtime/pluginRuntime/filePreviewQuote";
import {
  createPluginRuntimeHost,
  type PluginRuntimeCommandResult,
  type PluginRuntimeComposerHandlers,
  type PluginRuntimeHandlers,
  type PluginRuntimeHost,
  type PluginRuntimeHostState,
} from "@t3tools/client-runtime/pluginRuntime/host";
import type { IntentAnswer } from "@t3tools/client-runtime/pluginRuntime/intentRules";
import {
  type BrowserViewData,
  pluginRuntimeDelivery,
  pluginRuntimeUrl,
  type ComposerSurfaceMount,
  type LinkedItemsViewData,
  type PluginRuntimeArrangement,
  type PluginRuntimeMount,
  type SettingsPageMount,
  type SettingsSectionSlot,
  type SidebarCollectionRuntimeInput,
  type SidebarCollectionRuntimeResult,
  type SearchResults,
  type WorkspacePanelMount,
  type ComposerContextAnswer,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import { environmentSession } from "../../state/server.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { useUnadjustedBottomInset } from "../../ui/bottomInsets.ts";
import { useAppearance, useTheme } from "../../ui/theme.ts";
import { WebView } from "../../ui/WebView.tsx";
import { pluginRuntimeWebViewEvents } from "./runtimeWebViewEvents.ts";

/**
 * A plugin's browser contribution, rendered by the server's plugin runtime page. The page holds no
 * session: it reaches this client only through the bridge, which answers what the mounted surface
 * may ask and nothing else. Give it a key per mount; a new mount needs a new page.
 */
export function PluginRuntimeView(props: {
  readonly environmentId: EnvironmentId;
  readonly mount: PluginRuntimeMount;
  readonly handlers: PluginRuntimeHandlers;
  readonly label: string;
  /** Sizes the page to its content, for a strip beside a native view. */
  readonly fitContent?: boolean;
  /** Current rows of a mounted host view; sent to the page whenever they change. */
  readonly viewData?: LinkedItemsViewData;
  readonly onArrangement?: (arrangement: PluginRuntimeArrangement | null) => void;
  /** Where a settings section's views put the host's own section; null once the page fails. */
  readonly onSlot?: (slot: SettingsSectionSlot | null) => void;
  /** The measured height of the native section a settings section's page keeps room for. */
  readonly sectionHeight?: number;
  /** A command mount's composer edits. */
  readonly composer?: () => PluginRuntimeComposerHandlers;
  /** A composer part's native draft as it is now; sent to the page whenever it changes. */
  readonly composerState?: Pick<ComposerSurfaceMount, "composer" | "thread" | "editor">;
  readonly onCommandResult?: (result: PluginRuntimeCommandResult) => void;
  /** A composer intent mount's answer. */
  readonly onIntentResult?: (result: IntentAnswer) => void;
  /** A composer context mount's answer, once. */
  readonly onContextResult?: (result: ComposerContextAnswer) => void;
  /** The page could not load or run, or this environment has no runtime page. */
  readonly onFailed?: () => void;
  /** A file preview's quoted lines, already checked against the text the mount carries. */
  readonly onQuote?: (range: FilePreviewQuoteRange) => void;
  /** What a browser mount's tab now shows and allows; sent whenever it changes. */
  readonly browserData?: BrowserViewData;
  /** What now applies to a mounted settings page's fields; sent whenever it changes. */
  readonly settingsValues?: SettingsPageMount["values"];
  /** Runs the page out of sight, for a surface that only answers the host. */
  readonly headless?: boolean;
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
  const locale = useLocale();
  const theme = useTheme();
  const appearance = useAppearance();
  const connection = Option.getOrNull(
    useAtomValue(environmentSession.preparedConnectionValueAtom(props.environmentId)),
  );
  const runtimeUrl = connection === null ? null : pluginRuntimeUrl(connection.httpBaseUrl);
  const handlers = useRef(props.handlers);
  // Answers reach the latest review data, not the data at mount.
  useLayoutEffect(() => {
    handlers.current = props.handlers;
  });
  // iOS web views inset themselves by the safe area and keyboard; Android's leave it to the host.
  const bottomInset = useUnadjustedBottomInset();
  const host = useRef<PluginRuntimeHost | null>(null);
  const searchResults = useEffectEvent((results: SearchResults, query: string) =>
    props.onSearchResults?.(results, query),
  );
  const [state, setState] = useState<PluginRuntimeHostState>({ status: "loading" });
  const [events] = useState(() => pluginRuntimeWebViewEvents({ setState }));
  const [height, setHeight] = useState(0);
  const arrange = useEffectEvent((arrangement: PluginRuntimeArrangement | null) =>
    props.onArrangement?.(arrangement),
  );
  const placeSection = useEffectEvent((slot: SettingsSectionSlot | null) => props.onSlot?.(slot));
  const commandResult = useEffectEvent((result: PluginRuntimeCommandResult) =>
    props.onCommandResult?.(result),
  );
  const intentResult = useEffectEvent((result: IntentAnswer) => props.onIntentResult?.(result));
  const contextResult = useEffectEvent((result: ComposerContextAnswer) =>
    props.onContextResult?.(result),
  );
  const failed = useEffectEvent(() => props.onFailed?.());
  const quote = useEffectEvent((range: FilePreviewQuoteRange) => props.onQuote?.(range));
  const collect = useEffectEvent((result: SidebarCollectionRuntimeResult | null) =>
    props.onCollection?.(result),
  );
  const start = useEffectEvent(() =>
    createPluginRuntimeHost({
      mount: props.mount,
      theme: appearance,
      locale,
      handlers: () => handlers.current,
      send: (message) => events.deliver(pluginRuntimeDelivery(message)),
      onState: setState,
      onArrangement: (arrangement) => arrange(arrangement),
      onSlot: (slot) => placeSection(slot),
      onCollection: (result) => collect(result),
      onSize: setHeight,
      ...(props.composer ? { composer: () => props.composer!() } : {}),
      onCommandResult: (result) => commandResult(result),
      onQuote: (range) => quote(range),
      onIntentResult: (result) => intentResult(result),
      onContextResult: (result) => contextResult(result),
      onSearchResults: (results, query) => searchResults(results, query),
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

  // The page keeps a slot as tall as the native section measured here.
  useEffect(() => {
    if (props.sectionHeight !== undefined) host.current?.section(props.sectionHeight);
  }, [props.sectionHeight]);
  const settingsJson =
    props.settingsValues === undefined ? null : JSON.stringify(props.settingsValues);
  // A mounted settings page shows saves from anywhere, as desktop does.
  useEffect(() => {
    if (settingsJson !== null) host.current?.settings(JSON.parse(settingsJson));
  }, [settingsJson]);
  const mounted = state.status === "mounted";
  // The page answers queries once it has mounted; a new query cancels the last one there.
  useEffect(() => {
    if (mounted && props.query !== undefined) host.current?.query(props.query);
  }, [mounted, props.query]);

  const composerJson =
    props.composerState === undefined ? null : JSON.stringify(props.composerState);
  useEffect(() => {
    if (composerJson !== null) host.current?.updateComposer(JSON.parse(composerJson));
  }, [composerJson]);
  // The panel shows the project's work as it changes; the page keeps its own state.
  useEffect(() => {
    if (props.activity !== undefined) host.current?.activity(props.activity);
  }, [props.activity]);
  // A panel's calls answered by an earlier connection end with it; the page stays mounted.
  useEffect(() => {
    if (props.mount.surface !== "workspace.panel" || connection === null) return;
    return () => host.current?.cancelRequests();
  }, [connection, props.mount.surface]);

  const viewJson = props.viewData === undefined ? null : JSON.stringify(props.viewData);
  // The page holds its own copy of the host view's rows.
  useEffect(() => {
    if (viewJson !== null) host.current?.update(JSON.parse(viewJson));
  }, [viewJson]);
  const browserJson = props.browserData === undefined ? null : JSON.stringify(props.browserData);
  // Plugins act on what the tab shows now; the host checks every action again regardless.
  useEffect(() => {
    if (browserJson !== null) host.current?.browser(JSON.parse(browserJson));
  }, [browserJson]);
  const collectionJson =
    props.collectionInputs === undefined ? null : JSON.stringify(props.collectionInputs);
  // The page answers the host's latest threads, including any sent before it loaded.
  useEffect(() => {
    if (collectionJson === null || state.status !== "mounted") return;
    const inputs: ReadonlyArray<SidebarCollectionRuntimeInput> = JSON.parse(collectionJson);
    for (const input of inputs) host.current?.updateCollection(input);
  }, [collectionJson, state.status]);
  // A failed page arranges nothing, so the host shows every row.
  useEffect(() => {
    if (state.status !== "failed") return;
    arrange(null);
    collect(null);
    // A section whose views cannot load shows as it is, like a failed view on web.
    placeSection(null);
  }, [state.status]);
  const unreachable = runtimeUrl === null || state.status === "failed";
  // A page that leaves with its connection or fails takes its pending host work with it, and the
  // command runner learns it will never answer.
  useEffect(() => {
    if (!unreachable) return;
    host.current?.detach();
    failed();
  }, [unreachable]);

  // A strip that cannot load leaves the native view as it is, like a failed view on the web.
  if ((props.fitContent || props.headless) && (runtimeUrl === null || state.status === "failed"))
    return null;
  if (runtimeUrl === null || state.status === "failed")
    return (
      <View layout={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24 }}>
        <Text fontSize={15} color={theme.secondary} textAlign="center">
          {runtimeUrl === null
            ? m(msg`Connect to this environment to open ${{ name: props.label }}.`)
            : state.status === "failed" && state.reason === "unavailable"
              ? m(msg`${{ name: props.label }} isn't running on this environment.`)
              : state.status === "failed" && state.reason === "incompatible"
                ? m(
                    msg`${{ name: props.label }} needs a newer version of T3 Code on this environment to open on this device.`,
                  )
                : m(
                    msg`${{ name: props.label }} couldn't load. Check that the plugin is running and try again.`,
                  )}
        </Text>
      </View>
    );
  return (
    <View
      layout={
        props.headless
          ? { position: "absolute", width: 1, height: 1 }
          : props.fitContent
            ? { height }
            : { flex: 1, paddingBottom: bottomInset }
      }
      style={props.headless ? { opacity: 0 } : undefined}
    >
      <WebView
        source={{ url: runtimeUrl }}
        ephemeral
        nested={props.fitContent === true || props.headless === true}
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
