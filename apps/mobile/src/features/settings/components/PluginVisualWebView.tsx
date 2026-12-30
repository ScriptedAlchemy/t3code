import {
  loadPluginVisual,
  type PluginScreen,
  pluginVisualUpdate,
  visualTimeoutMs,
} from "@t3tools/client-runtime/pluginCatalog/screens";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PluginScreenView } from "@t3tools/contracts/pluginScreens";
import * as Option from "effect/Option";
import { useGT } from "gt-react-native";
import { use, useEffect, useEffectEvent, useRef, useState } from "react";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { ScreenScrollViewBottomInset } from "../../../components/ui/ScreenScrollView";
import { usePreparedConnection } from "../../../state/session";

/**
 * A plugin's own drawing of its screen, in a page with no origin, session or way to navigate.
 * Give it the visual's hash as its key: new data reaches the running page, new code needs a new one.
 */
export function PluginVisualWebView(props: {
  readonly environmentId: EnvironmentId;
  readonly screen: PluginScreen;
  readonly visual: NonNullable<PluginScreenView["visual"]>;
  readonly label: string;
  readonly onFail: () => void;
}) {
  const { visual, onFail } = props;
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const tabBarInset = use(ScreenScrollViewBottomInset);
  const connection = usePreparedConnection(props.environmentId);
  const httpBaseUrl = Option.isSome(connection) ? connection.value.httpBaseUrl : null;
  const webView = useRef<WebView>(null);
  const [html, setHtml] = useState<string | null>(null);
  const [ready, setReady] = useState(false);

  const load = useEffectEvent((baseUrl: string, signal: AbortSignal) =>
    loadPluginVisual(baseUrl, props.screen, visual, signal),
  );
  const fail = useEffectEvent(onFail);
  const loaded = html !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Downloads the page once; a changed address restarts only an unfinished download.
  useEffect(() => {
    if (loaded || httpBaseUrl === null) return;
    const controller = new AbortController();
    load(httpBaseUrl, controller.signal).then(
      (page) => {
        if (!controller.signal.aborted) setHtml(page);
      },
      () => {
        if (!controller.signal.aborted) fail();
      },
    );
    return () => controller.abort();
  }, [loaded, httpBaseUrl]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A page that never reports itself gives way to the list.
  useEffect(() => {
    if (ready) return;
    const timer = setTimeout(() => fail(), visualTimeoutMs(loaded));
    return () => clearTimeout(timer);
  }, [ready, loaded]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The native page is outside React; it also gets data that changed while it loaded.
  useEffect(() => {
    if (ready) webView.current?.injectJavaScript(pluginVisualUpdate(visual.data));
  }, [ready, visual.data]);

  return (
    <View className="flex-1" style={{ paddingBottom: Math.max(insets.bottom, tabBarInset) }}>
      {html === null ? null : (
        <WebView<object>
          ref={webView}
          source={{ html }}
          accessibilityLabel={props.label}
          style={{ flex: 1, backgroundColor: "transparent" }}
          // An address outside this list would open in the system browser; the gate below refuses it.
          originWhitelist={["*"]}
          onShouldStartLoadWithRequest={({ url }) => url === "about:blank"}
          setSupportMultipleWindows={false}
          javaScriptCanOpenWindowsAutomatically={false}
          // On Android this clears the whole app's cookies, and a page with no origin keeps none.
          incognito={Platform.OS === "ios"}
          cacheEnabled={false}
          domStorageEnabled={false}
          sharedCookiesEnabled={false}
          thirdPartyCookiesEnabled={false}
          allowFileAccess={false}
          geolocationEnabled={false}
          mediaCapturePermissionGrantType="deny"
          allowsLinkPreview={false}
          contentInsetAdjustmentBehavior="never"
          scrollEnabled={false}
          bounces={false}
          overScrollMode="never"
          onMessage={({ nativeEvent }) => {
            if (nativeEvent.data === "t3-visual-ready") setReady(true);
            else if (nativeEvent.data === "t3-visual-error") onFail();
          }}
          onError={onFail}
          onContentProcessDidTerminate={onFail}
          onRenderProcessGone={onFail}
        />
      )}
      {ready ? null : (
        <View
          accessible
          accessibilityRole="progressbar"
          accessibilityLabel={gt`Loading…`}
          className="absolute inset-0 items-center justify-center bg-sheet-solid"
        >
          <AppActivityIndicator />
        </View>
      )}
    </View>
  );
}
