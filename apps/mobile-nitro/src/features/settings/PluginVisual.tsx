import {
  loadPluginVisual,
  type PluginScreen,
  pluginVisualUpdate,
  visualTimeoutMs,
} from "@t3tools/client-runtime/pluginCatalog/screens";
import type { PluginScreenView } from "@t3tools/contracts/pluginScreens";
import { View } from "nitro-ui-renderer";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { type RunScript, WebView } from "../../ui/WebView.tsx";

const READY_MESSAGE = "t3-visual-ready";
const ERROR_MESSAGE = "t3-visual-error";

/**
 * A plugin's own picture of its screen, in a page without an origin, storage or navigation. The
 * page can only say that it is ready or failed. Key it by the visual's hash: new data reaches the
 * running page, a new script needs a new one.
 */
export function PluginVisual(props: {
  readonly httpBaseUrl: string;
  readonly screen: PluginScreen;
  readonly visual: NonNullable<PluginScreenView["visual"]>;
  readonly onFailed: () => void;
}) {
  const { data } = props.visual;
  const theme = useTheme();
  const insets = useSafeArea("top", "left", "right");
  const bottom = useBottomInset();
  const [source, setSource] = useState<{ readonly html: string } | null>(null);
  const [ready, setReady] = useState(false);
  const run = useRef<RunScript | null>(null);
  /** The data the page has. */
  const sent = useRef(data);
  const fail = useEffectEvent(() => props.onFailed());
  const load = useEffectEvent((signal: AbortSignal) => {
    sent.current = data;
    return loadPluginVisual(props.httpBaseUrl, props.screen, props.visual, signal);
  });

  // Downloads the page once per mount: a reconnect must not restart a running one.
  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal).then(
      (html) => {
        if (!controller.signal.aborted) setSource({ html });
      },
      () => {
        if (!controller.signal.aborted) fail();
      },
    );
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (ready) return;
    const timer = setTimeout(() => fail(), visualTimeoutMs(source !== null));
    return () => clearTimeout(timer);
  }, [source, ready]);

  useEffect(() => {
    if (!ready || sent.current === data) return;
    sent.current = data;
    run.current?.(pluginVisualUpdate(data));
  }, [ready, data]);

  return (
    <View
      layout={{
        flex: 1,
        paddingTop: insets.top,
        paddingLeft: insets.left,
        paddingRight: insets.right,
        paddingBottom: bottom,
      }}
      style={{ background: theme.screen }}
    >
      <View layout={{ flex: 1 }}>
        {source === null ? null : (
          <WebView
            source={source}
            allowedURLs={["about:blank"]}
            ephemeral
            nested
            scrollEnabled={false}
            onAttach={(_post, runScript) => {
              run.current = runScript;
              return () => {
                run.current = null;
              };
            }}
            onMessage={(message) => {
              if (message === READY_MESSAGE) setReady(true);
              else if (message === ERROR_MESSAGE) props.onFailed();
            }}
            onLoadError={() => props.onFailed()}
            onTerminate={() => props.onFailed()}
            layout={{ flex: 1 }}
          />
        )}
        {ready ? null : (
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
          >
            <ActivityIndicator />
          </View>
        )}
      </View>
    </View>
  );
}
