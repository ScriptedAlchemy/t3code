import "../i18n/initializeI18n";
import { createPluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import {
  PLUGIN_RUNTIME_EVENT,
  type PluginRuntimeInbound,
  type PluginRuntimeOutbound,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/inter";
import "../index.css";

import { I18nProvider } from "../i18n/I18nProvider";
import { startI18n, whenLocaleReady } from "../i18n/runtime";
import { SharedTooltipProvider } from "../components/ui/shared-tooltip";
import { initializeInstalledFeatures } from "../federation/featurePlugins";
import { getUiComposition } from "../federation/uiComposition";
import { setAppearanceMode } from "../hooks/useTheme";
import { PluginRuntimeSurface } from "./PluginRuntimeSurface";

declare global {
  interface Window {
    ReactNativeWebView?: { postMessage: (message: string) => void };
  }
}

const post = (message: PluginRuntimeOutbound) =>
  window.ReactNativeWebView?.postMessage(JSON.stringify(message));
const bridge = createPluginRuntimeClient(post);
window.addEventListener(PLUGIN_RUNTIME_EVENT, (event) => {
  if (event instanceof MessageEvent && typeof event.data === "string") bridge.receive(event.data);
});

/** The same installed selection the web app reads, composed by the same host code. */
async function composeInstalledPlugins() {
  const response = await fetch("/federation/feature-plugins.json", {
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
  });
  if (response.status !== 200) throw new Error("No installed plugins.");
  // The same UI selection the web app composes with, so a selected view replacement shows here too.
  await initializeInstalledFeatures(
    import.meta.env.VITE_T3CODE_UI_PLUGINS?.trim() || undefined,
    await response.json(),
  );
  return getUiComposition();
}

const root = document.getElementById("t3-plugin-runtime");
if (root) {
  startI18n();
  const composition = composeInstalledPlugins();
  // Unhandled here: a rejected composition is reported once the host mounts a surface.
  composition.catch(() => {});
  let rendered = false;
  bridge.onMount((message: Extract<PluginRuntimeInbound, { _tag: "mount" }>) => {
    if (rendered) return;
    rendered = true;
    // The app's own appearance, including its override, rather than the web view's system default.
    if (!setAppearanceMode(message.theme))
      document.documentElement.classList.toggle("dark", message.theme === "dark");
    void Promise.all([composition, whenLocaleReady()]).then(
      ([registry]) =>
        createRoot(root).render(
          <I18nProvider>
            <SharedTooltipProvider>
              <PluginRuntimeSurface
                bridge={bridge}
                mount={message.mount}
                registry={registry}
                locale={message.locale}
              />
            </SharedTooltipProvider>
          </I18nProvider>,
        ),
      () => post({ _tag: "failed", reason: "load-failed" }),
    );
  });
  post({ _tag: "ready" });
}
