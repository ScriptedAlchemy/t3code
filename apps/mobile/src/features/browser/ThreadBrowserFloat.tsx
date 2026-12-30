import { useIsFocused } from "@react-navigation/native";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { latestAgentPreview } from "@t3tools/client-runtime/state/pluginPreviews";
import type { PluginPreviewSession } from "@t3tools/contracts/pluginPreview";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import { previewPdfAssetUrl } from "@t3tools/shared/preview";
import * as Option from "effect/Option";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import Animated, { FadeIn, FadeOut, ReduceMotion } from "react-native-reanimated";

import { SymbolView } from "../../components/ui/AppSymbol";
import { useAppForeground } from "../../lib/appState";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { browserTabTitle } from "./browserTabs";
import { PreviewStreamWebView } from "./PreviewStreamWebView";
import { useThreadServerBrowserTabs } from "../../state/preview";
import { usePreparedConnection } from "../../state/session";
import { usePluginPreviewSessions } from "../../state/pluginPreviews";
import { FloatingPluginFrame } from "../previews/PluginObservation";

const PLAYER_LONG_SIDE = 184;
const PLAYER_ENTERING = FadeIn.duration(180).reduceMotion(ReduceMotion.System);
const PLAYER_EXITING = FadeOut.duration(120).reduceMotion(ReduceMotion.System);

export function ThreadBrowserFloat(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Whether the environment serves browser tabs. */
  readonly enabled: boolean;
  readonly top: number;
  readonly onOpen: (tabId: string) => void;
  readonly onOpenPlugin: () => void;
}) {
  // Read here rather than by the thread screen, so a list read re-renders only the float.
  const { tabs, loaded } = useThreadServerBrowserTabs(props);
  const [tabId, setTabId] = useState<string | null>(null);
  // The reveal requests already seen, so only a tab revealed after the first
  // list pops the player.
  const [seen, setSeen] = useState<{
    readonly tabs: ReadonlyArray<PreviewSessionSnapshot>;
    readonly reveals: ReadonlyMap<string, string | undefined>;
  } | null>(null);
  if (loaded && seen?.tabs !== tabs) {
    setSeen({
      tabs,
      reveals: new Map(tabs.map((tab) => [tab.tabId, tab.revealRequest?.id])),
    });
    const previous = seen?.reveals;
    const opened =
      previous === undefined
        ? undefined
        : tabs.findLast(
            (tab) =>
              tab.reveal === true &&
              (tab.revealRequest
                ? previous.get(tab.tabId) !== tab.revealRequest.id
                : !previous.has(tab.tabId)),
          );
    if (opened !== undefined) setTabId(opened.tabId);
  }
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const sessions = usePluginPreviewSessions(props.environmentId, props.threadId);
  const latest = latestAgentPreview(sessions);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const plugin = latest && latest.incarnation !== dismissed ? latest : undefined;
  const tab = tabs.find((entry) => entry.tabId === tabId);
  const source = plugin ?? tab;
  if (!source || !focused) return null;
  const close = () => {
    if (plugin) setDismissed(plugin.incarnation);
    else setTabId(null);
  };
  return (
    <FloatingPlayer
      environmentId={props.environmentId}
      threadId={props.threadId}
      source={source}
      live={foreground}
      top={props.top}
      onOpen={() => {
        close();
        if (plugin) props.onOpenPlugin();
        else if (tab) props.onOpen(tab.tabId);
      }}
      onClose={close}
    />
  );
}

function FloatingPlayer(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly source: PreviewSessionSnapshot | PluginPreviewSession;
  readonly live: boolean;
  readonly top: number;
  readonly onOpen: () => void;
  readonly onClose: () => void;
}) {
  const source = props.source;
  const { themeVariables } = useAppearancePreferences();
  const gt = useGT();
  const resolveMessage = useMessages();
  const prepared = usePreparedConnection(props.environmentId);
  const httpBaseUrl = Option.isSome(prepared) ? prepared.value.httpBaseUrl : null;
  const [viewport, setViewport] = useState<{ width: number; height: number } | null>(null);
  const size = "tabId" in source ? viewport : source.observation;
  const aspect = Math.min(Math.max(size ? size.width / size.height : 16 / 10, 0.5), 2);
  const width = aspect >= 1 ? PLAYER_LONG_SIDE : Math.round(PLAYER_LONG_SIDE * aspect);
  const height = Math.round(width / aspect);
  const background = themeVariables["--color-sheet-solid"];
  return (
    <Animated.View
      entering={PLAYER_ENTERING}
      exiting={PLAYER_EXITING}
      className="absolute right-3 z-30 overflow-hidden rounded-2xl border border-border shadow-md shadow-black/20"
      style={{ top: props.top, width, height, backgroundColor: background }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          "tabId" in source
            ? gt`Open browser, ${{ title: browserTabTitle(source, resolveMessage) }}`
            : source.target.title
        }
        accessibilityHint={"tabId" in source ? gt`Opens the browser tab full screen` : undefined}
        onPress={props.onOpen}
        className="flex-1"
      >
        <View pointerEvents="none" className="flex-1">
          {"tabId" in source ? (
            <PreviewStreamWebView
              environmentId={props.environmentId}
              threadId={props.threadId}
              tabId={source.tabId}
              pdfUri={
                source.navStatus._tag === "Success"
                  ? previewPdfAssetUrl(source.navStatus.url, httpBaseUrl)
                  : null
              }
              interactive={false}
              background={background}
              compact
              paused={!props.live}
              onViewport={setViewport}
              onGone={props.onClose}
            />
          ) : props.live ? (
            <FloatingPluginFrame session={source} aspect={(width - 2) / (height - 2)} />
          ) : null}
        </View>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Close floating preview`}
        hitSlop={8}
        onPress={props.onClose}
        className="absolute right-1.5 top-1.5 size-6 items-center justify-center rounded-full bg-black/55"
      >
        <SymbolView name="xmark" size={11} tintColor="#ffffff" type="monochrome" />
      </Pressable>
    </Animated.View>
  );
}
