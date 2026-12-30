import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { latestAgentPreview } from "@t3tools/client-runtime/state/pluginPreviews";
import type { PluginPreviewSession } from "@t3tools/contracts/pluginPreview";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import { previewPdfAssetUrl } from "@t3tools/shared/preview";
import { useState } from "react";
import { View } from "nitro-ui-renderer";

import { useThreadServerBrowserTabs } from "../../state/preview.ts";
import { environmentSession } from "../../state/server.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { PreviewStream } from "./PreviewStream.tsx";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import { usePluginPreviewSessions } from "../../state/pluginPreviews.ts";
import { FloatingPluginFrame } from "../previews/PluginObservation.tsx";

const PLAYER_LONG_SIDE = 184;

export function ThreadBrowserFloat(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Whether the environment serves browser tabs. */
  readonly enabled: boolean;
  readonly onOpen: (tabId: string) => void;
  readonly onOpenPlugin: () => void;
}) {
  // Read here rather than by the thread screen, so a list read re-renders only the float.
  const { tabs, loaded } = useThreadServerBrowserTabs(props);
  const [tabId, setTabId] = useState<string | null>(null);
  // The reveal requests already seen, so only a tab revealed after the first list pops the player.
  const [seen, setSeen] = useState<{
    readonly tabs: ReadonlyArray<PreviewSessionSnapshot>;
    readonly reveals: ReadonlyMap<string, string | undefined>;
  } | null>(null);
  if (loaded && seen?.tabs !== tabs) {
    setSeen({ tabs, reveals: new Map(tabs.map((tab) => [tab.tabId, tab.revealRequest?.id])) });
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
  readonly onOpen: () => void;
  readonly onClose: () => void;
}) {
  const source = props.source;
  const theme = useTheme();
  const insets = useSafeArea("top", "right");
  const prepared = useAtomValue(
    environmentSession.preparedConnectionValueAtom(props.environmentId),
  );
  const httpBaseUrl = prepared._tag === "Some" ? prepared.value.httpBaseUrl : null;
  const [viewport, setViewport] = useState<{ width: number; height: number } | null>(null);
  const size = "tabId" in source ? viewport : source.observation;
  const aspect = Math.min(Math.max(size ? size.width / size.height : 16 / 10, 0.5), 2);
  const width = aspect >= 1 ? PLAYER_LONG_SIDE : Math.round(PLAYER_LONG_SIDE * aspect);
  const height = Math.round(width / aspect);
  return (
    <View
      layout={{
        position: "absolute",
        top: insets.top + 8,
        right: insets.right + 12,
        width,
        height,
        overflow: "hidden",
        borderWidth: 1,
      }}
      style={{
        background: theme.sheet,
        borderColor: theme.border,
        cornerRadius: 16,
      }}
    >
      <Pressable onPress={props.onOpen} layout={{ flex: 1 }}>
        <View layout={{ flex: 1 }} isUserInteractionEnabled={false}>
          {"tabId" in source ? (
            <PreviewStream
              environmentId={props.environmentId}
              threadId={props.threadId}
              tabId={source.tabId}
              pdfUri={
                source.navStatus._tag === "Success"
                  ? previewPdfAssetUrl(source.navStatus.url, httpBaseUrl)
                  : null
              }
              interactive={false}
              background={theme.sheet}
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
        onPress={props.onClose}
        layout={{
          position: "absolute",
          top: 6,
          right: 6,
          width: 24,
          height: 24,
          alignItems: "center",
          justifyContent: "center",
        }}
        style={{ background: "rgba(0,0,0,0.55)", cornerRadius: 12 }}
      >
        <Icon name="xmark" size={11} color="#ffffff" />
      </Pressable>
    </View>
  );
}
